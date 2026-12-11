import express from 'express';
import http from 'http';
import cors from 'cors';
import mysql from 'mysql2/promise';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Server as SocketServer } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';
import XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import fs from 'fs';
import zlib from 'zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL || process.env.DRIZZLE_DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = mysql.createPool({ uri: DATABASE_URL, ssl: { rejectUnauthorized: false }, connectionLimit: 8, dateStrings: true });
const app = express();
const server = http.createServer(app);
const io = new SocketServer(server, { cors: { origin: true, credentials: true } });
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req,res,next) => { res.set('Cache-Control','no-store'); next(); });

const q = async (sql, params = []) => (await pool.query(sql, params))[0];
const execSql = async (sql, params = []) => (await pool.execute(sql, params))[0];
const secret = () => process.env.JWT_SECRET || process.env.MANUS_JWT_SECRET || 'oneira-dev-secret-change-me';
const sign = user => jwt.sign({ id: user.id, role: user.role, storeId: user.store_id || null, storeName: user.store_name || user.storeName || null, name: user.name }, secret(), { expiresIn: '7d' });
const tokenFrom = req => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '';
const auth = (roles = []) => (req, res, next) => {
  try {
    req.user = jwt.verify(tokenFrom(req), secret());
    if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: '无权限' });
    next();
  } catch { res.status(401).json({ error: '登录已失效' }); }
};
const authQuery = (roles = []) => (req, res, next) => { try { req.user = jwt.verify(tokenFrom(req) || String(req.query.token || ''), secret()); if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: '无权限' }); next(); } catch { res.status(401).json({ error: '登录已失效' }); } };
async function verifyActionPassword(req, res, next) {
  const password = String(req.body?.password || '');
  if (!password) return res.status(400).json({ error: '请输入身份口令' });
  try {
    if (req.user.role === 'store') {
      const rows = await q('SELECT login_code FROM stores WHERE id=? AND status=\'active\'', [req.user.storeId]);
      if (!rows.length || password !== String(rows[0].login_code || '')) return res.status(401).json({ error: '身份口令错误' });
    } else {
      const rows = await q('SELECT password_hash FROM users WHERE id=? AND role=?', [req.user.id, req.user.role]);
      if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash || ''))) return res.status(401).json({ error: '身份口令错误' });
    }
    next();
  } catch (e) { res.status(500).json({ error: '身份口令校验失败' }); }
}
const json = value => (value == null ? {} : typeof value === 'string' ? JSON.parse(value) : value);
async function inTransaction(work) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const tx = { q: async (sql, params=[]) => (await conn.query(sql, params))[0], exec: async (sql, params=[]) => (await conn.execute(sql, params))[0] };
    const result = await work(tx);
    await conn.commit();
    return result;
  } catch (error) {
    try { await conn.rollback(); } catch {}
    throw error;
  } finally { conn.release(); }
}
// Goal progress is based on the actual received amount, never gross revenue.
const reportRevenue = payload => Number(payload?.received ?? 0);
// ---- 月度损益与工时工资（V5.3）----
// 纯函数，不依赖数据库；单测直接抽取本段验证。
const OVERTIME_RATE = 15; // 全职加班单价（元/时）
const PARTTIME_RATE = 12.5; // 兼职时薪（元/时）
const PL_COST_FIELDS = ['material_cost','packaging_cost','labor_social','dorm_fee','rent_commission','rent_fixed','marketing_fee','utilities_fee','office_fee','supplies_cost','storage_fee','payment_fee','other_fee','transport_fee','depreciation','non_operating_income','non_operating_expense','income_tax','vat'];
/* V5.3.13 · 费用中文名（与前端 PL_COST_META 一致，供费用导入按名匹配与模板生成） */
const PL_COST_LABELS = {material_cost:'原料成本',packaging_cost:'包材成本',labor_social:'人力成本（社保、公积金等）',dorm_fee:'员工宿舍费',rent_commission:'提成租金',rent_fixed:'固定租金、物业费',marketing_fee:'推广费',utilities_fee:'水电费',office_fee:'办公费用',supplies_cost:'物料成本',storage_fee:'仓储费',payment_fee:'收款手续费',other_fee:'其他费用',transport_fee:'运输费',depreciation:'折旧摊销费',vat:'增值税',non_operating_income:'营业外收入',non_operating_expense:'营业外支出',income_tax:'所得税费用'};
const PL_COST_LABEL_TO_FIELD = Object.fromEntries(Object.entries(PL_COST_LABELS).map(([f, label]) => [label.replace(/\s+/g, ''), f]));
/* V5.3.18 · 每日损益的 12 项固定费用（月金额 ÷ 当月天数取整，见方案 §2.4） */
const PL_FIXED_COST_FIELDS = ['labor_social','dorm_fee','rent_commission','rent_fixed','marketing_fee','utilities_fee','office_fee','supplies_cost','storage_fee','other_fee','transport_fee','depreciation'];
/* V5.3.18 · 预判默认值（按沣西吾悦 Excel 表里写死的率与数，用户 2026-12-01 定直接用；pct 存百分比数字，amount 存月金额） */
const PL_FORECAST_DEFAULTS = {
  material_daily_pct: { kind: 'pct', value: 29 },
  waste_material_pct: { kind: 'pct', value: 30 },
  packaging_daily_pct: { kind: 'pct', value: 4.5 },
  payment_daily_pct: { kind: 'pct', value: 1.2 },
  r48_pct: { kind: 'pct', value: 3 },
  vat_rate: { kind: 'pct', value: 6 },
  material_budget_pct: { kind: 'pct', value: 39 },
  packaging_budget_pct: { kind: 'pct', value: 6 },
  payment_budget_pct: { kind: 'pct', value: 2 },
  production_waste_budget_pct: { kind: 'pct', value: 1 },
  discount_budget_pct: { kind: 'pct', value: 7 },
  discount_budget_base: { kind: 'amount', value: 240000 },
  cost_labor_social: { kind: 'amount', value: 0 },
  cost_dorm_fee: { kind: 'amount', value: 0 },
  cost_rent_commission: { kind: 'amount', value: 0 },
  cost_rent_fixed: { kind: 'amount', value: 0 },
  cost_marketing_fee: { kind: 'amount', value: 0 },
  cost_utilities_fee: { kind: 'amount', value: 0 },
  cost_office_fee: { kind: 'amount', value: 0 },
  cost_supplies_cost: { kind: 'amount', value: 0 },
  cost_storage_fee: { kind: 'amount', value: 0 },
  cost_other_fee: { kind: 'amount', value: 0 },
  cost_transport_fee: { kind: 'amount', value: 0 },
  cost_depreciation: { kind: 'amount', value: 0 }
};
/* V5.3.13 · 费用导入解析（纯函数）：表格两列 费用项目/金额，按中文名精确匹配（去空格）；返回 {items:[{field,label,value,line}], unknown:[{line,label,raw}], invalid:[{line,label,raw,reason}]}；同名重复行以后者为准 */
function parseCostImportRows(aoa) {
  const norm = v => String(v ?? '').replace(/\s+/g, '');
  const parseAmt = v => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(String(v).replace(/[,￥¥\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  let headerRow = -1, labelCol = -1, amountCol = -1;
  for (let r = 0; r < (aoa || []).length; r++) {
    const row = aoa[r] || [];
    for (let c = 0; c < row.length; c++) if (norm(row[c]) === '费用项目') { headerRow = r; labelCol = c; break; }
    if (headerRow >= 0) break;
  }
  if (headerRow < 0) return { items: [], unknown: [], invalid: [], error: '未找到“费用项目”列' };
  const header = aoa[headerRow] || [];
  for (let c = 0; c < header.length; c++) if (['金额', '金额（元）', '金额(元）', '金额(元)', '金额元'].includes(norm(header[c]))) { amountCol = c; break; }
  if (amountCol < 0) amountCol = labelCol + 1;
  const byField = new Map(), unknown = [], invalid = [];
  for (let r = headerRow + 1; r < aoa.length; r++) {
    const row = aoa[r] || [];
    const label = String(row[labelCol] ?? '').trim();
    const raw = row[amountCol];
    if (!label && (raw === '' || raw === null || raw === undefined)) continue;
    if (!label) { unknown.push({ line: r + 1, label: '', raw: String(raw ?? '') }); continue; }
    const field = PL_COST_LABEL_TO_FIELD[norm(label)];
    if (!field) { unknown.push({ line: r + 1, label, raw: String(raw ?? '') }); continue; }
    const v = parseAmt(raw);
    if (v === null || v < 0) { invalid.push({ line: r + 1, label, raw: String(raw ?? ''), reason: v === null ? '金额不是数字' : '金额不能为负' }); continue; }
    byField.set(field, { field, label: PL_COST_LABELS[field], value: v, line: r + 1 });
  }
  return { items: [...byField.values()], unknown, invalid };
}
/* V5.3.13 · 费用导入合并（纯函数）：未列出的项保持原值，绝不置零 */
function mergeCostImport(current, items) {
  const next = {};
  for (const f of PL_COST_FIELDS) next[f] = Number(current?.[f] || 0);
  for (const it of items || []) if (PL_COST_FIELDS.includes(it.field)) next[it.field] = Number(it.value) || 0;
  return next;
}
/* V5.3.13 · 费用模板（纯函数）：返回 XLSX workbook；19 项两列，金额预填当前值 */
function buildCostTemplateWorkbook(costs) {
  const rows = [['费用项目', '金额（元）']];
  for (const f of PL_COST_FIELDS) rows.push([PL_COST_LABELS[f], Number(costs?.[f] || 0)]);
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 28 }, { wch: 16 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '本月费用');
  return wb;
}

/* V5.3.26 · 管理员一键导出全部数据（纯函数部分）：
   实测结论——SheetJS 社区版写 xlsx 时会丢弃单元格样式（加粗/底色）与冻结窗格（cell.s 与
   ws['!freeze'] 写出后均不存在），但列宽（!cols）与数字格式（cell.z）可正常写出。因此表头
   加粗+浅底色、冻结首行靠 styleXlsxBuffer 对生成的 zip 做后处理：往 xl/styles.xml 追加一个
   加粗字体、一个浅紫底色填充与一个表头 xf，再往每张表的 sheetView 里写 <pane ySplit=1> 并给
   首行单元格打上该 xf。zip 只用 Node 内置 zlib + 手写 CRC32 处理，不新增依赖。 */
/* Excel 日期序列号：1899-12-30 起算，避开 JS Date 的时区问题；支持 'YYYY-MM-DD' 与 'YYYY-MM-DD HH:MM:SS' */
function excelSerial(v) {
  if (v == null || v === '') return null;
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const days = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) + 25569;
  if (m[4] === undefined) return days;
  return days + ((+m[4]) * 3600 + (+m[5]) * 60 + (+(m[6] || 0))) / 86400;
}
/* CRC32（zip 用，标准多项式 0xEDB88320） */
const CRC32_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
/* 解出 zip 条目：[{name, time, date, content(Buffer, 已解压)}]；解析失败返回 null */
function unzipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12), date = buf.readUInt16LE(p + 14);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const fnLen = buf.readUInt16LE(p + 28), exLen = buf.readUInt16LE(p + 30), coLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + fnLen);
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) return null;
    const lfn = buf.readUInt16LE(lho + 26), lex = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lfn + lex;
    if (dataStart + csize > buf.length) return null;
    const comp = buf.subarray(dataStart, dataStart + csize);
    let content;
    try { content = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp); } catch { return null; }
    if (content.length !== usize) return null;
    entries.push({ name, time, date, content });
    p += 46 + fnLen + exLen + coLen;
  }
  return entries;
}
/* 把条目写回 zip（全部按 STORED 存放，Excel 可正常打开） */
function zipEntries(entries) {
  const parts = [], cd = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.content);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt16LE(e.time, 10); lh.writeUInt16LE(e.date, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(e.content.length, 18); lh.writeUInt32LE(e.content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, nameBuf, e.content);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10); c.writeUInt16LE(e.time, 12); c.writeUInt16LE(e.date, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(e.content.length, 20); c.writeUInt32LE(e.content.length, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt16LE(0, 30); c.writeUInt16LE(0, 32);
    c.writeUInt16LE(0, 34); c.writeUInt16LE(0, 36); c.writeUInt32LE(0, 38); c.writeUInt32LE(offset, 42);
    cd.push(c, nameBuf);
    offset += 30 + nameBuf.length + e.content.length;
  }
  const cdBuf = Buffer.concat(cd);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}
/* 往 styles.xml 追加表头样式（加粗 + 浅紫底 F2F0F7），返回 {xml, headerXf}；结构不符返回 null（调用方降级为不加样式） */
function patchExportStyles(xml) {
  const fontsM = xml.match(/<fonts count="(\d+)">/);
  const fillsM = xml.match(/<fills count="(\d+)">/);
  const xfsM = xml.match(/<cellXfs count="(\d+)">/);
  if (!fontsM || !fillsM || !xfsM || !xml.includes('</fonts>') || !xml.includes('</fills>') || !xml.includes('</cellXfs>')) return null;
  const fontId = Number(fontsM[1]), fillId = Number(fillsM[1]), headerXf = Number(xfsM[1]);
  xml = xml.replace(/<fonts count="\d+">/, `<fonts count="${fontId + 1}">`)
    .replace('</fonts>', `<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font></fonts>`);
  xml = xml.replace(/<fills count="\d+">/, `<fills count="${fillId + 1}">`)
    .replace('</fills>', `<fill><patternFill patternType="solid"><fgColor rgb="FFF2F0F7"/><bgColor rgb="FFF2F0F7"/></patternFill></fill></fills>`);
  xml = xml.replace(/<cellXfs count="\d+">/, `<cellXfs count="${headerXf + 1}">`)
    .replace('</cellXfs>', `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>`);
  return { xml, headerXf };
}
/* 单张表：冻结首行 + 首行单元格打表头样式 */
function patchExportSheetXml(xml, headerXf) {
  if (!xml.includes('<pane')) {
    const nv = xml.replace(/<sheetView([^>]*?)\/>/, `<sheetView$1><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView>`);
    if (nv !== xml) xml = nv;
  }
  if (headerXf != null) {
    xml = xml.replace(/<row r="1"([^>]*)>([\s\S]*?)<\/row>/, (m, attrs, inner) => {
      const styled = inner.replace(/<c r="([A-Z]+1)"([^>]*?)>/g, (cm, ref, rest) => {
        if (/ s="/.test(rest)) return `<c r="${ref}"${rest.replace(/ s="[^"]*"/, ` s="${headerXf}"`)}>`;
        return `<c r="${ref}" s="${headerXf}"${rest}>`;
      });
      return `<row r="1"${attrs}>${styled}</row>`;
    });
  }
  return xml;
}
/* zip 后处理：每张表冻结首行、首行加粗+浅底色；解析失败时原样返回 */
function styleXlsxBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const entries = unzipEntries(buf);
  if (!entries) return buf;
  const byName = new Map(entries.map(e => [e.name, e]));
  const wbXml = byName.get('xl/workbook.xml')?.content.toString('utf8') || '';
  const relsXml = byName.get('xl/_rels/workbook.xml.rels')?.content.toString('utf8') || '';
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /Id="([^"]+)"/.exec(m[0])?.[1], tg = /Target="([^"]+)"/.exec(m[0])?.[1];
    if (id && tg) relMap.set(id, tg);
  }
  let sheetFiles = [];
  for (const m of wbXml.matchAll(/<sheet\b[^>]*r:id="([^"]+)"[^>]*\/>/g)) {
    const tg = relMap.get(m[1]);
    if (tg) sheetFiles.push(tg.startsWith('xl/') ? tg : 'xl/' + tg.replace(/^\//, ''));
  }
  if (!sheetFiles.length) sheetFiles = entries.filter(e => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).map(e => e.name);
  let headerXf = null;
  const styles = byName.get('xl/styles.xml');
  if (styles) {
    const patched = patchExportStyles(styles.content.toString('utf8'));
    if (patched) { styles.content = Buffer.from(patched.xml, 'utf8'); headerXf = patched.headerXf; }
  }
  for (const f of sheetFiles) {
    const e = byName.get(f);
    if (e) e.content = Buffer.from(patchExportSheetXml(e.content.toString('utf8'), headerXf), 'utf8');
  }
  return zipEntries(entries);
}
/* 导出列规格：h 表头，t 类型（date/datetime/money/qty/int/pct/num6/text） */
const EXPORT_NUM_FMT = { date:'yyyy-mm-dd', datetime:'yyyy-mm-dd hh:mm', money:'#,##0.00', qty:'#,##0.00', int:'#,##0', pct:'0.0"%"', num6:'#,##0.000000' };
function dispWidth(s) { let w = 0; for (const ch of String(s ?? '')) w += ch.charCodeAt(0) > 255 ? 2 : 1; return w; }
function buildExportSheet(wb, name, columns, rows) {
  const safeName = String(name).replace(/[\[\]:*?\/\\]/g, '').slice(0, 31) || '数据';
  const aoa = [columns.map(c => c.h), ...rows.map(r => r.map(v => v ?? null))];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let ri = 1; ri < aoa.length; ri++) {
    for (let ci = 0; ci < columns.length; ci++) {
      const t = columns[ci].t;
      if (t === 'text') continue;
      const ref = XLSX.utils.encode_cell({ r: ri, c: ci });
      const raw = aoa[ri][ci];
      if (t === 'date' || t === 'datetime') {
        const serial = excelSerial(raw);
        if (serial == null) { delete ws[ref]; continue; }
        ws[ref] = { t:'n', v: serial, z: EXPORT_NUM_FMT[t] };
      } else {
        const n = Number(raw);
        if (raw == null || raw === '' || !Number.isFinite(n)) { delete ws[ref]; continue; }
        if (!ws[ref]) ws[ref] = { t:'n', v: n }; else { ws[ref].t = 'n'; ws[ref].v = n; }
        ws[ref].z = EXPORT_NUM_FMT[t];
      }
    }
  }
  ws['!cols'] = columns.map((c, ci) => {
    let w = dispWidth(c.h);
    for (const r of aoa.slice(1, 301)) {
      const v = r[ci];
      if (v == null || v === '') continue;
      let s;
      if (c.t === 'date') s = String(v).slice(0, 10);
      else if (c.t === 'datetime') s = String(v).slice(0, 16);
      else if (c.t === 'money' || c.t === 'qty') s = Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      else if (c.t === 'int') s = String(Math.round(Number(v) || 0));
      else if (c.t === 'pct') s = String(v) + '%';
      else s = String(v);
      w = Math.max(w, dispWidth(s));
    }
    const min = c.t === 'datetime' ? 17 : c.t === 'date' ? 12 : (c.t === 'money' || c.t === 'qty') ? 14 : 10;
    return { wch: Math.min(42, Math.max(min, w + 2)) };
  });
  XLSX.utils.book_append_sheet(wb, ws, safeName);
}
/* 日报摊平字段（与前端 standardFields 同源同序；第 5 项为历史别名键） */
const REPORT_EXPORT_FIELDS = [
  ['totalRevenue','总营业额','元','money','revenue'],
  ['discounts','优惠/折扣券合计','元','money'],
  ['received','实收金额','元','money'],
  ['onlineMeituanGroup','美团团购','元','money'],
  ['onlineMeituanDelivery','美团外卖','元','money'],
  ['onlineDouyinGroup','抖音团购','元','money'],
  ['onlineTaobaoFlash','淘宝闪购','元','money'],
  ['platformTotal','合计平台收入','元','money'],
  ['memberCardConsumption','会员卡消费','元','money'],
  ['memberCardRecharge','会员卡充值','元','money'],
  ['cash','现金','元','money'],
  ['onsiteDigital','微信/支付宝/云闪付到店','元','money'],
  ['trialCount','试吃数量','个','int'],
  ['wasteCount','报损数量','个','int'],
  ['trialAmount','试吃金额','元','money'],
  ['trialRatio','试吃占比','%','pct'],
  ['wasteAmount','报损金额','元','money'],
  ['wasteRatio','报损占比','%','pct','wasteRate'],
  ['physicalCardBalance','会员实体卡余量','张','int'],
  ['eggTartGiftCount','蛋挞抖音赠送','个','int'],
  ['eggTartGiftAmount','蛋挞赠送金额','元','money'],
  ['orders','订单量','单','int'],
  ['members','会员新增','人','int'],
  ['productionWaste','生产报废','元','money'],
  ['eveningWaste','晚间报废','元','money'],
  ['checkinWaste','打卡及其他报废','元','money'],
  ['trialSaleWaste','试卖报废','元','money'],
];
/* 预判项目中文名（与前端 PL_FORECAST_META 同源） */
const FORECAST_LABELS = { material_daily_pct:'原料日预估率', waste_material_pct:'报废食材率', packaging_daily_pct:'包材日预估率', payment_daily_pct:'手续费日预估率', r48_pct:'R48', vat_rate:'增值税率', material_budget_pct:'原料预算率', packaging_budget_pct:'包材预算率', payment_budget_pct:'手续费预算率', production_waste_budget_pct:'生产报废预算率', discount_budget_pct:'优惠预算率', discount_budget_base:'优惠预算基数', cost_labor_social:'社保、公积金计划', cost_dorm_fee:'员工宿舍费计划', cost_rent_commission:'提成租金计划', cost_rent_fixed:'固定租金、物业费计划', cost_marketing_fee:'推广费计划', cost_utilities_fee:'水电费计划', cost_office_fee:'办公费用计划', cost_supplies_cost:'物料成本计划', cost_storage_fee:'仓储费计划', cost_other_fee:'其他费用计划', cost_transport_fee:'运输费计划', cost_depreciation:'折旧摊销费计划' };
const EXPORT_ROLE_LABEL = { store:'店长', ops:'运营', admin:'管理员' };
const EXPORT_GROUP_LABEL = { front:'前厅', kitchen:'后厨', hq:'总部' };
const EXPORT_GOAL_RULE_LABEL = { average:'按天平均', weekendWeight:'周末权重', holidayWeight:'节假日权重（含调休）' };
const EXPORT_ISSUE_STATUS_LABEL = { pending:'待处理', processing:'处理中', resolved:'已解决', closed:'已关闭' };
const EXPORT_EXC_STATUS_LABEL = { open:'待处理', processing:'处理中', resolved:'已解决', ignored:'已忽略' };
const EXPORT_ANN_TYPE_LABEL = { note:'标注', comment:'评论', reminder:'提醒', special:'特殊情况' };
/* V5.3.26 · 全部数据工作簿（纯函数）：每种业务数据一张表；敏感列（登录口令、密码哈希、AI Key）
   与原始 JSON（日报 payload、审计 detail、导入 summary）不导出；系统表（迁移记录）不导出。 */
function buildAllDataWorkbook(d) {
  const wb = XLSX.utils.book_new();
  const S = (name, cols, rows) => buildExportSheet(wb, name, cols, rows);
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const weatherOf = r => [r.weather_desc, r.weather_temp != null ? Number(r.weather_temp) + '°C' : ''].filter(Boolean).join(' ');
  S('门店', [
    {h:'门店ID',t:'int'},{h:'门店名称',t:'text'},{h:'地址',t:'text'},{h:'城市',t:'text'},
    {h:'纬度',t:'num6'},{h:'经度',t:'num6'},{h:'店长',t:'text'},{h:'状态',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.stores.map(s => [s.id, s.name, s.address, s.city, s.lat, s.lng, s.manager_name, s.status === 'active' ? '在营' : '停用', s.created_at]));
  S('用户账号', [
    {h:'用户ID',t:'int'},{h:'姓名',t:'text'},{h:'所属门店',t:'text'},{h:'角色',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.users.map(u => [u.id, u.name, u.store_name || (u.store_id ? '' : '总部'), EXPORT_ROLE_LABEL[u.role] || u.role, u.created_at]));
  const canonKeys = new Set(REPORT_EXPORT_FIELDS.map(f => f[0]).concat(['revenue', 'wasteRate']));
  const customFields = (d.fields || []).filter(f => f.enabled && !canonKeys.has(f.key));
  const reportCols = [{h:'日期',t:'date'},{h:'门店',t:'text'},{h:'提交人',t:'text'},{h:'天气',t:'text'}];
  for (const [key, label, unit, type, fallback] of REPORT_EXPORT_FIELDS) {
    reportCols.push({h: unit ? `${label}（${unit}）` : label, t: type, key, fallback});
    if (key === 'orders') reportCols.push({h:'客单价（元）', t:'money', key:'__avgOrderValue'});
  }
  reportCols.push({h:'备注', t:'text', key:'note'});
  for (const f of customFields) reportCols.push({h: f.unit ? `${f.label}（${f.unit}）` : f.label, t: f.field_type === 'number' ? 'qty' : 'text', key: f.key});
  const reportRows = d.reports.map(r => {
    const p = json(r.payload);
    const revenue = num(p.totalRevenue ?? p.revenue);
    const orders = num(p.orders);
    const row = [String(r.report_date).slice(0, 10), r.store_name, r.submitter_name, weatherOf(r)];
    for (const [key, label, unit, type, fallback] of REPORT_EXPORT_FIELDS) {
      row.push(num(p[key] ?? (fallback ? p[fallback] : undefined)));
      if (key === 'orders') row.push(revenue != null && orders ? Math.round(revenue / orders * 100) / 100 : null);
    }
    row.push(p.note ?? null);
    for (const f of customFields) row.push(f.field_type === 'number' ? num(p[f.key]) : (p[f.key] ?? null));
    return row;
  });
  S('日报', reportCols, reportRows);
  S('月费用', [
    {h:'门店',t:'text'},{h:'月份',t:'text'},
    ...PL_COST_FIELDS.map(f => ({h: `${PL_COST_LABELS[f]}（元）`, t:'money'})),
    {h:'录入人',t:'text'},{h:'更新时间',t:'datetime'},
  ], d.costs.map(c => [c.store_name, c.month, ...PL_COST_FIELDS.map(f => num(c[f])), c.creator_name, c.updated_at]));
  S('员工', [
    {h:'员工ID',t:'int'},{h:'姓名',t:'text'},{h:'所属门店',t:'text'},{h:'分组',t:'text'},{h:'用工类型',t:'text'},
    {h:'职位',t:'text'},{h:'月工资基数（元）',t:'money'},{h:'应出勤天数',t:'int'},{h:'状态',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.staff.map(s => [s.id, s.name, s.store_name || '总部', EXPORT_GROUP_LABEL[s.group] || s.group, s.employment_type === 'part' ? '兼职' : '全职', s.position, num(s.monthly_base), s.workdays_per_month, s.enabled ? '在职' : '已停用', s.created_at]));
  S('工时', [
    {h:'员工',t:'text'},{h:'所属门店',t:'text'},{h:'分组',t:'text'},{h:'日期',t:'date'},{h:'工时（小时）',t:'qty'},
  ], d.hours.map(w => [w.staff_name, w.store_name || '总部', EXPORT_GROUP_LABEL[w.staff_group] || w.staff_group, String(w.work_date).slice(0, 10), num(w.hours)]));
  S('预判', [
    {h:'门店',t:'text'},{h:'月份',t:'text'},{h:'项目',t:'text'},{h:'类型',t:'text'},{h:'数值',t:'qty'},{h:'是否锁定',t:'text'},{h:'来源',t:'text'},{h:'最后修改人',t:'text'},{h:'更新时间',t:'datetime'},
  ], d.forecasts.map(f => [f.store_name, f.month, FORECAST_LABELS[f.field] || f.field, f.kind === 'pct' ? '百分比' : '金额', num(f.value), f.locked ? '是' : '否', f.source === 'manual' ? '手动' : '自动', f.updated_by, f.updated_at]));
  S('月目标', [
    {h:'门店',t:'text'},{h:'月份',t:'text'},{h:'目标类型',t:'text'},{h:'目标值（元）',t:'money'},{h:'拆分规则',t:'text'},{h:'版本',t:'int'},{h:'是否锁定',t:'text'},{h:'创建人',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.goals.map(g => [g.store_name, g.month, g.goal_type === 'revenue' ? '实收金额目标' : g.goal_type, num(g.goal_value), EXPORT_GOAL_RULE_LABEL[g.rule] || g.rule, g.version, g.locked ? '是' : '否', g.creator_name, g.created_at]));
  S('每日任务', [
    {h:'门店',t:'text'},{h:'日期',t:'date'},{h:'任务标题',t:'text'},{h:'目标值（元）',t:'money'},{h:'单位',t:'text'},{h:'实际值（元）',t:'money'},{h:'状态',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.tasks.map(t => [t.store_name, String(t.task_date).slice(0, 10), t.title, num(t.target_value), t.unit, num(t.actual_value), t.status === 'done' ? '已完成' : '进行中', t.created_at]));
  S('周月复盘', [
    {h:'门店',t:'text'},{h:'周期类型',t:'text'},{h:'周期',t:'text'},{h:'标题',t:'text'},{h:'内容',t:'text'},{h:'亮点',t:'text'},{h:'问题',t:'text'},{h:'下一步',t:'text'},{h:'作者',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.reviews.map(r => [r.store_name, r.period_type === 'week' ? '周' : r.period_type === 'month' ? '月' : r.period_type, r.period_key, r.title, r.content, r.highlights, r.blockers, r.next_actions, r.author_name, r.created_at]));
  S('日历备注', [
    {h:'门店',t:'text'},{h:'日期',t:'date'},{h:'类型',t:'text'},{h:'标题',t:'text'},{h:'内容',t:'text'},{h:'提醒时间',t:'datetime'},{h:'状态',t:'text'},{h:'作者',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.annotations.map(a => [a.store_name, String(a.annotation_date).slice(0, 10), EXPORT_ANN_TYPE_LABEL[a.annotation_type] || a.annotation_type, a.title, a.content, a.reminder_at, a.status === 'done' ? '已完成' : '待办', a.author_name, a.created_at]));
  S('反馈建议', [
    {h:'门店',t:'text'},{h:'提交人',t:'text'},{h:'类型',t:'text'},{h:'内容',t:'text'},{h:'状态',t:'text'},{h:'处理人',t:'text'},{h:'处理时间',t:'datetime'},{h:'处理备注',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.issues.map(i => [i.store_name, i.submitter_name, i.type, i.content, EXPORT_ISSUE_STATUS_LABEL[i.status] || i.status, i.handler_name, i.handled_at, i.handling_note, i.created_at]));
  S('报货分类', [
    {h:'门店',t:'text'},{h:'分类编码',t:'text'},{h:'分类名称',t:'text'},{h:'排序',t:'int'},{h:'状态',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.categories.map(c => [c.store_name, c.category_code, c.name, c.sort_order, c.enabled ? '启用' : '停用', c.created_at]));
  S('报货产品', [
    {h:'门店',t:'text'},{h:'分类',t:'text'},{h:'SKU',t:'text'},{h:'产品名称',t:'text'},{h:'单位',t:'text'},{h:'单价（元）',t:'money'},{h:'排序',t:'int'},{h:'状态',t:'text'},{h:'备注',t:'text'},
  ], d.products.map(p => [p.store_name, p.category_name, p.sku, p.name, p.unit, num(p.unit_price), p.sort_order, p.enabled ? '启用' : '停用', p.note]));
  S('每日报货', [
    {h:'门店',t:'text'},{h:'日期',t:'date'},{h:'目标金额（元）',t:'money'},{h:'状态',t:'text'},{h:'总数量',t:'qty'},{h:'总金额（元）',t:'money'},{h:'提交人',t:'text'},{h:'提交时间',t:'datetime'},
  ], d.orders.map(o => [o.store_name, String(o.order_date).slice(0, 10), num(o.target_value), o.status === 'submitted' ? '已提交' : '草稿', num(o.total_quantity), num(o.total_amount), o.submitter_name, o.submitted_at]));
  S('报货明细', [
    {h:'门店',t:'text'},{h:'日期',t:'date'},{h:'分类',t:'text'},{h:'SKU',t:'text'},{h:'产品名称',t:'text'},{h:'单位',t:'text'},{h:'单价（元）',t:'money'},{h:'数量',t:'qty'},{h:'金额（元）',t:'money'},
  ], d.orderItems.map(i => [i.store_name, String(i.order_date).slice(0, 10), i.category_name, i.sku, i.product_name, i.unit, num(i.unit_price), num(i.quantity), num(i.amount)]));
  S('目标版本', [
    {h:'门店',t:'text'},{h:'月份',t:'text'},{h:'目标',t:'text'},{h:'版本',t:'int'},{h:'目标值（元）',t:'money'},{h:'拆分规则',t:'text'},{h:'修改人',t:'text'},{h:'修改原因',t:'text'},{h:'创建时间',t:'datetime'},
  ], d.goalVersions.map(v => [v.store_name, v.month, '实收金额目标', v.version, num(v.goal_value), EXPORT_GOAL_RULE_LABEL[v.rule] || v.rule, v.changer_name, v.reason, v.created_at]));
  S('异常记录', [
    {h:'门店',t:'text'},{h:'日期',t:'date'},{h:'异常类型',t:'text'},{h:'状态',t:'text'},{h:'备注',t:'text'},{h:'处理人',t:'text'},{h:'处理时间',t:'datetime'},{h:'创建时间',t:'datetime'},
  ], d.exceptions.map(e => [e.store_name, String(e.exception_date).slice(0, 10), e.exception_type, EXPORT_EXC_STATUS_LABEL[e.status] || e.status, e.note, e.handler_name, e.handled_at, e.created_at]));
  S('排行指标', [
    {h:'指标',t:'text'},{h:'标签',t:'text'},{h:'单位',t:'text'},{h:'来源',t:'text'},{h:'聚合方式',t:'text'},{h:'状态',t:'text'},{h:'排序',t:'int'},
  ], d.ranking.map(m => [m.metric_key, m.label, m.unit, m.source_key, m.aggregation === 'avg' ? '平均' : '合计', m.enabled ? '启用' : '停用', m.sort_order]));
  S('导入记录', [
    {h:'门店',t:'text'},{h:'来源文件',t:'text'},{h:'行数',t:'int'},{h:'导入人',t:'text'},{h:'导入时间',t:'datetime'},
  ], d.imports.map(i => [i.store_name, i.source_name, i.row_count, i.importer_name, i.created_at]));
  S('日报字段', [
    {h:'字段',t:'text'},{h:'键名',t:'text'},{h:'类型',t:'text'},{h:'单位',t:'text'},{h:'必填',t:'text'},{h:'排序',t:'int'},{h:'启用',t:'text'},
  ], d.fields.map(f => [f.label, f.key, f.field_type === 'number' ? '数字' : '文字', f.unit, f.required ? '是' : '否', f.sort_order, f.enabled ? '是' : '否']));
  S('审计日志', [
    {h:'时间',t:'datetime'},{h:'操作人',t:'text'},{h:'动作',t:'text'},{h:'对象',t:'text'},{h:'对象ID',t:'text'},
  ], d.audit.map(a => [a.created_at, a.user_name, a.action, a.entity, a.entity_id]));
  return wb;
}

/* V5.3.46 · 数据备份导入导出（纯函数部分）：
   备份 = 与一键导出 XLSX 同一批 22 张业务表，按父表在先的顺序排列；每行按原始值原样导出
   （id、时间戳、JSON 列的原始值都保留；导出时只去掉 users.password_hash）。
   门店 login_code 保留：它是门店登录必需的，备份的用途就是整库恢复，且文件本身已含全部经营数据。
   导入只认白名单里的表与列，多余键丢弃；JSON 列在入库前 stringify；upsert 按主键 id。 */
const BACKUP_VERSION = '5.3.46';
const BACKUP_TABLES = [
  { table: 'stores', columns: ['id','name','address','city','lat','lng','login_code','manager_name','status','created_at'] },
  { table: 'users', columns: ['id','name','store_id','role','created_at'] },
  { table: 'report_fields', columns: ['id','label','key','field_type','unit','required','sort_order','enabled'] },
  { table: 'daily_reports', columns: ['id','store_id','report_date','submitted_by','submitted_by_name','payload','version','weather_code','weather_temp','weather_desc','created_at','updated_at'] },
  { table: 'monthly_costs', columns: ['id','store_id','month','material_cost','packaging_cost','labor_social','dorm_fee','rent_commission','rent_fixed','marketing_fee','utilities_fee','office_fee','supplies_cost','storage_fee','payment_fee','other_fee','transport_fee','depreciation','non_operating_income','non_operating_expense','income_tax','vat','created_by','created_at','updated_at'] },
  { table: 'staff', columns: ['id','store_id','name','group','employment_type','monthly_base','workdays_per_month','position','enabled','created_at','updated_at'] },
  { table: 'work_hours', columns: ['id','staff_id','work_date','hours','created_at','updated_at'] },
  { table: 'pl_forecasts', columns: ['id','store_id','month','field','kind','value','locked','source','updated_by','created_at','updated_at'] },
  { table: 'monthly_goals', columns: ['id','store_id','month','goal_type','goal_value','rule','created_by','version','locked','created_at'] },
  { table: 'tasks', columns: ['id','store_id','goal_id','title','target_value','unit','task_date','actual_value','status','created_at'] },
  { table: 'period_reviews', columns: ['id','store_id','author_id','author_role','period_type','period_key','title','content','highlights','blockers','next_actions','manual_metrics','auto_snapshot','created_at','updated_at'] },
  { table: 'calendar_annotations', columns: ['id','store_id','annotation_date','author_id','author_name','annotation_type','title','content','reminder_at','status','created_at','updated_at'] },
  { table: 'issues', columns: ['id','store_id','submitter_name','type','content','status','handler_id','handled_at','handling_note','created_at'] },
  { table: 'ordering_categories', columns: ['id','store_id','category_code','name','sort_order','enabled','created_at','updated_at'] },
  { table: 'ordering_products', columns: ['id','store_id','category_id','sku','name','unit','unit_price','sort_order','enabled','note','created_at','updated_at'] },
  { table: 'daily_orders', columns: ['id','store_id','order_date','target_value','status','total_quantity','total_amount','created_by','submitted_by','submitted_by_name','submitted_at','created_at','updated_at'] },
  { table: 'daily_order_items', columns: ['id','order_id','product_id','sku','product_name','category_name','unit','unit_price','quantity','amount','sort_order'] },
  { table: 'goal_versions', columns: ['id','goal_id','store_id','month','version','goal_value','rule','snapshot','changed_by','reason','created_at'] },
  { table: 'operational_exceptions', columns: ['id','exception_key','store_id','exception_date','exception_type','status','note','handled_by','handled_at','created_at','updated_at'] },
  { table: 'ranking_metrics', columns: ['id','metric_key','label','unit','source_key','aggregation','enabled','sort_order'] },
  { table: 'ordering_imports', columns: ['id','store_id','source_name','row_count','summary','imported_by','created_at'] },
  { table: 'audit_logs', columns: ['id','user_id','action','entity','entity_id','detail','created_at'] },
];
const BACKUP_TABLE_MAP = new Map(BACKUP_TABLES.map(t => [t.table, t]));
const BACKUP_JSON_COLUMNS = new Set(['payload','detail','summary','snapshot','manual_metrics','auto_snapshot']);
const BACKUP_SENSITIVE_COLUMNS = { users: new Set(['password_hash']) };
/* 备份导出时去掉敏感列（users.password_hash；ai_settings 表不在备份批次内，其 api_key 不会出现在备份里） */
function sanitizeBackupRow(table, row) {
  const out = { ...row };
  for (const c of (BACKUP_SENSITIVE_COLUMNS[table] || [])) delete out[c];
  return out;
}
/* 校验备份文件结构：app 必须是 'oneira'、tables 必须是对象、只认导出过的表名、每张表是数组、每行是对象且带整数 id */
function validateBackupFile(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: '备份文件不是一个 JSON 对象' };
  if (data.app !== 'oneira') return { ok: false, error: '不是 ONEIRA 的备份文件（app 字段应为 oneira）' };
  const tables = data.tables;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) return { ok: false, error: '备份文件缺少 tables 对象' };
  for (const name of Object.keys(tables)) {
    if (!BACKUP_TABLE_MAP.has(name)) return { ok: false, error: `未知的表：${name}` };
    const rows = tables[name];
    if (!Array.isArray(rows)) return { ok: false, error: `表 ${name} 不是数组` };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, error: `表 ${name} 第 ${i + 1} 行不是对象` };
      if (!Number.isInteger(r.id)) return { ok: false, error: `表 ${name} 第 ${i + 1} 行缺少整数 id` };
    }
  }
  return { ok: true, tables };
}
/* 导入行过滤：只留白名单列，多余键丢弃；JSON 列的对象/数组先 stringify 再入库 */
function filterBackupRow(table, row) {
  const spec = BACKUP_TABLE_MAP.get(table);
  if (!spec) return null;
  const out = {};
  for (const col of spec.columns) {
    if (!(col in row) || row[col] === undefined) continue;
    const v = row[col];
    out[col] = (v != null && BACKUP_JSON_COLUMNS.has(col)) ? (typeof v === 'string' ? v : JSON.stringify(v)) : v;
  }
  return out;
}
/* 生成单行 upsert：INSERT ... ON DUPLICATE KEY UPDATE（主键 id 冲突时更新除 id 外的全部列）；
   除 id 外无可写列时返回 null（调用方按“已存在”计，不报错） */
function buildBackupUpsert(table, row) {
  const clean = filterBackupRow(table, row);
  if (!clean || !Number.isInteger(clean.id)) return null;
  const cols = Object.keys(clean);
  const updateCols = cols.filter(c => c !== 'id');
  if (!updateCols.length) return null;
  const qid = c => '`' + String(c).replace(/`/g, '') + '`';
  const sql = `INSERT INTO ${qid(table)} (${cols.map(qid).join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON DUPLICATE KEY UPDATE ${updateCols.map(c => `${qid(c)}=VALUES(${qid(c)})`).join(',')}`;
  return { sql, params: cols.map(c => clean[c]) };
}

const round2 = v => Math.round(Number(v || 0) * 100) / 100;
// 每日工资：全职 日薪=月基数/应出勤天数，时薪=日薪/8，8小时内按时薪、超出按15元/时；兼职按12.5元/时；工时非法返回 null。
function calcDailyWage(staff, hours) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h < 0 || h > 24) return null;
  const base = Number(staff?.monthly_base || 0);
  const days = Number(staff?.workdays_per_month || 0);
  if (!(base >= 0) || !(days > 0)) return null;
  if (h === 0) return 0;
  if (staff?.employment_type === 'part') return round2(h * PARTTIME_RATE);
  const hourly = (base / days) / 8;
  return round2(Math.min(h, 8) * hourly + Math.max(h - 8, 0) * OVERTIME_RATE);
}
// 损益表：收入取日报汇总，成本取月费用录入，人力取工时模块；全部金额保留 2 位小数。
function buildPL(input = {}) {
  const costs = input.costs || {};
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const revenue = num(input.revenue);
  const discounts = num(input.discounts);
  const received = num(input.received);
  const vat = num(input.vat);
  const wasteByCat = { trial: num(input.wasteByCat?.trial), production: num(input.wasteByCat?.production), evening: num(input.wasteByCat?.evening), checkin: num(input.wasteByCat?.checkin), trialSale: num(input.wasteByCat?.trialSale) };
  let wasteTotal = wasteByCat.trial + wasteByCat.production + wasteByCat.evening + wasteByCat.checkin + wasteByCat.trialSale;
  if (wasteTotal === 0 && num(input.wasteAmountFallback) > 0) wasteTotal = num(input.wasteAmountFallback);
  const materialCost = num(input.materialCost);
  const packagingCost = num(input.packagingCost);
  const afterTaxReceived = received - vat;
  const preWasteIncome = revenue + wasteTotal;
  /* V5.3.18 · 报废食材成本排除试卖报废（按沣西吾悦 Excel：报废食材合计不含试卖；wasteTotal 与 preWasteIncome 仍含试卖，收入侧不变） */
  const wasteExTrial = wasteTotal - wasteByCat.trialSale;
  const wasteMaterialTotal = preWasteIncome > 0 ? materialCost * wasteExTrial / preWasteIncome : 0;
  const wasteMaterialByCat = {};
  for (const k of Object.keys(wasteByCat)) wasteMaterialByCat[k] = k === 'trialSale' ? 0 : (preWasteIncome > 0 ? wasteByCat[k] * materialCost / preWasteIncome : 0);
  const normalMaterialCost = materialCost - wasteMaterialTotal;
  const totalCost = materialCost + packagingCost;
  const grossProfit = afterTaxReceived - totalCost;
  const laborFront = num(input.laborFront);
  const laborKitchen = num(input.laborKitchen);
  const laborHq = num(input.laborHq);
  const laborTotal = laborFront + laborKitchen + laborHq;
  const salesExpenses = laborTotal + num(costs.labor_social) + num(costs.dorm_fee) + num(costs.rent_commission) + num(costs.rent_fixed) + num(costs.marketing_fee) + num(costs.utilities_fee) + num(costs.office_fee) + num(costs.supplies_cost) + num(costs.storage_fee) + num(costs.payment_fee) + num(costs.other_fee) + num(costs.transport_fee) + num(costs.depreciation);
  const operatingProfit = grossProfit - salesExpenses;
  const nonOperatingIncome = num(costs.non_operating_income);
  const nonOperatingExpense = num(costs.non_operating_expense);
  const totalProfit = operatingProfit + nonOperatingIncome - nonOperatingExpense;
  const incomeTax = num(costs.income_tax);
  const netFinance = totalProfit - incomeTax;
  const netDividend = netFinance + num(costs.depreciation);
  const r2obj = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round2(v)]));
  return {
    revenue: round2(revenue), discounts: round2(discounts), received: round2(received), vat: round2(vat),
    afterTaxReceived: round2(afterTaxReceived), preWasteIncome: round2(preWasteIncome),
    wasteByCat: r2obj(wasteByCat), wasteTotal: round2(wasteTotal),
    wasteMaterialByCat: r2obj(wasteMaterialByCat), wasteMaterialTotal: round2(wasteMaterialTotal),
    materialCost: round2(materialCost), normalMaterialCost: round2(normalMaterialCost),
    packagingCost: round2(packagingCost), totalCost: round2(totalCost), grossProfit: round2(grossProfit),
    laborFront: round2(laborFront), laborKitchen: round2(laborKitchen), laborHq: round2(laborHq), laborTotal: round2(laborTotal),
    costs: Object.fromEntries(PL_COST_FIELDS.map(f => [f, round2(num(costs[f]))])),
    salesExpenses: round2(salesExpenses), operatingProfit: round2(operatingProfit),
    nonOperatingIncome: round2(nonOperatingIncome), nonOperatingExpense: round2(nonOperatingExpense),
    totalProfit: round2(totalProfit), incomeTax: round2(incomeTax),
    netFinance: round2(netFinance), netDividend: round2(netDividend)
  };
}
/* V5.3.18 · 每日损益行（纯函数）：按沣西吾悦 Excel 日列公式；每日金额取整（Math.round）；率全部取自 input.rates，不写死数字；不依赖数据库。
   input: { date, hasReport, revenue, discounts, received, wasteByCat:{trial,production,evening,checkin,trialSale}, wasteAmountFallback,
     laborFront, laborKitchen, laborHq, hours, staffCount, missingWageCount, hoursRecorded,
     fixedCosts:{12 项月金额}, fixedSource, daysInMonth, rates:{materialDailyPct,wasteMaterialPct,packagingDailyPct,paymentDailyPct,r48Pct,vatRate}, marks } */
function buildDailyPL(input = {}) {
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const rates = input.rates || {};
  const rate = k => num(rates[k]);
  const revenue = num(input.revenue);
  const discounts = num(input.discounts);
  const received = num(input.received);
  const vat = Math.round(received * (rate('vatRate') / 100) / 1.06);
  const afterTaxReceived = received - vat;
  const wasteByCat = { trial: num(input.wasteByCat?.trial), production: num(input.wasteByCat?.production), evening: num(input.wasteByCat?.evening), checkin: num(input.wasteByCat?.checkin), trialSale: num(input.wasteByCat?.trialSale) };
  let wasteTotal = wasteByCat.trial + wasteByCat.production + wasteByCat.evening + wasteByCat.checkin + wasteByCat.trialSale;
  if (wasteTotal === 0 && num(input.wasteAmountFallback) > 0) wasteTotal = num(input.wasteAmountFallback);
  const wasteExTrial = wasteTotal - wasteByCat.trialSale;
  const materialDailyPct = rate('materialDailyPct');
  const wasteMaterialPct = rate('wasteMaterialPct');
  const materialCost = Math.round(revenue * materialDailyPct / 100 + wasteExTrial * wasteMaterialPct / 100);
  const packagingCost = Math.round(revenue * rate('packagingDailyPct') / 100);
  const wasteMaterialTotal = Math.round(wasteExTrial * wasteMaterialPct / 100);
  const normalMaterialCost = Math.round(revenue * materialDailyPct / 100);
  const grossProfit = afterTaxReceived - materialCost - packagingCost;
  const laborFront = num(input.laborFront);
  const laborKitchen = num(input.laborKitchen);
  const laborHq = num(input.laborHq);
  const laborTotal = laborFront + laborKitchen + laborHq;
  const daysInMonth = Math.max(1, Math.round(num(input.daysInMonth)) || 30);
  const fixedMonthly = input.fixedCosts || {};
  const fixedCosts = {};
  for (const f of PL_FIXED_COST_FIELDS) fixedCosts[f] = Math.round(num(fixedMonthly[f]) / daysInMonth);
  const fixedTotal = Object.values(fixedCosts).reduce((a, b) => a + b, 0);
  const paymentFee = Math.round(received * rate('paymentDailyPct') / 100);
  const r48 = Math.round(afterTaxReceived * rate('r48Pct') / 100);
  const salesExpenses = laborTotal + fixedTotal + paymentFee + r48;
  const operatingProfit = grossProfit - salesExpenses;
  return {
    date: input.date || '', hasReport: !!input.hasReport,
    revenue, discounts, received, vat, afterTaxReceived,
    wasteByCat, wasteTotal,
    materialCost, packagingCost, wasteMaterialTotal, normalMaterialCost, grossProfit,
    laborFront, laborKitchen, laborHq, laborTotal,
    fixedCosts, fixedSource: input.fixedSource || 'none',
    paymentFee, r48, salesExpenses, operatingProfit,
    hours: num(input.hours), staffCount: Math.round(num(input.staffCount)),
    missingWageCount: Math.round(num(input.missingWageCount)),
    hoursRecorded: !!input.hoursRecorded,
    marks: Array.isArray(input.marks) ? input.marks.slice() : []
  };
}
/* V5.3.18 · 日报 payload 解析（与 getPLData 的 SQL 口径一致：totalRevenue fallback revenue；received 缺失时按 营业额−优惠 推算）；
   V5.3.21 · 报废串联（用户 2026-12-02 定）：试吃报废＝试吃金额（trialAmount），生产报废＝生产报损（productionWaste，日报表新增字段），
   晚间报废＝报损金额（wasteAmount），打卡及其他报废＝蛋挞赠送金额（eggTartGiftAmount）；试卖报废仍读 trialSaleWaste。
   旧字段 eveningWaste / checkinWaste 不再有入口（表单里没有），不再读。wasteAmountFallback 仍保留：5 类全 0 且 wasteAmount>0 时才兜底，
   但 wasteAmount 现已是晚间报废，所以该兜底正常情况下不会触发，仅防旧数据。 */
function parseDailyReportPayload(p) {
  const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const revenue = n(p?.totalRevenue ?? p?.revenue);
  const discounts = n(p?.discounts);
  const received = (p?.received === undefined || p?.received === null) ? revenue - discounts : n(p.received);
  const wasteByCat = { trial: n(p?.trialAmount), production: n(p?.productionWaste), evening: n(p?.wasteAmount), checkin: n(p?.eggTartGiftAmount), trialSale: n(p?.trialSaleWaste) };
  let wasteTotal = wasteByCat.trial + wasteByCat.production + wasteByCat.evening + wasteByCat.checkin + wasteByCat.trialSale;
  if (wasteTotal === 0 && n(p?.wasteAmount) > 0) wasteTotal = n(p.wasteAmount);
  return { revenue, discounts, received, wasteByCat, wasteTotal, wasteAmountFallback: n(p?.wasteAmount) };
}
/* V5.3.13 · 损益表导出行（纯函数）：与前端 plSection 同样的顺序与项目名；金额保留 2 位小数 */
function plCsvRows(p) {
  const c = p.costs || {}, w = p.wasteByCat || {}, wm = p.wasteMaterialByCat || {};
  const m2 = v => (Math.round(Number(v || 0) * 100) / 100).toFixed(2);
  return [
    ['营业额流水', m2(p.revenue)],
    ['优惠组成（财务）', m2(-Number(p.discounts || 0))],
    ['实收金额（财务）', m2(p.received)],
    ['增值税', m2(p.vat)],
    ['税后实收', m2(p.afterTaxReceived)],
    ['折前及报废前收入', m2(p.preWasteIncome)],
    ['报废', m2(p.wasteTotal)],
    ['其中：试吃报废', m2(w.trial)],
    ['生产报废', m2(w.production)],
    ['晚间报废', m2(w.evening)],
    ['打卡及其他报废', m2(w.checkin)],
    ['试卖报废', m2(w.trialSale)],
    ['综合总成本', m2(p.totalCost)],
    ['包材成本', m2(p.packagingCost)],
    ['原料总成本', m2(p.materialCost)],
    ['其中：正常售卖食材成本', m2(p.normalMaterialCost)],
    ['报废食材成本', m2(p.wasteMaterialTotal)],
    ['其中：试吃报废食材成本', m2(wm.trial)],
    ['生产报废食材成本', m2(wm.production)],
    ['晚间报废食材成本', m2(wm.evening)],
    ['打卡及其他报废食材成本', m2(wm.checkin)],
    ['试卖报废食材成本', m2(wm.trialSale)],
    ['营业毛利', m2(p.grossProfit)],
    ['减：销售费用', m2(p.salesExpenses)],
    ['人力成本（人员工资）', m2(p.laborTotal)],
    ['其中：前厅工资', m2(p.laborFront)],
    ['后厨工资', m2(p.laborKitchen)],
    ['总部工资（按活跃门店平摊）', m2(p.laborHq)],
    ['人力成本（社保、公积金等）', m2(c.labor_social)],
    ['人力成本（员工宿舍费）', m2(c.dorm_fee)],
    ['提成租金', m2(c.rent_commission)],
    ['固定租金、物业费', m2(c.rent_fixed)],
    ['推广费', m2(c.marketing_fee)],
    ['水电费', m2(c.utilities_fee)],
    ['办公费用', m2(c.office_fee)],
    ['物料成本', m2(c.supplies_cost)],
    ['仓储费', m2(c.storage_fee)],
    ['其他费用-收款手续费', m2(c.payment_fee)],
    ['其他费用', m2(c.other_fee)],
    ['运输费', m2(c.transport_fee)],
    ['折旧摊销费', m2(c.depreciation)],
    ['营业利润', m2(p.operatingProfit)],
    ['加：营业外收入', m2(c.non_operating_income)],
    ['减：营业外支出', m2(c.non_operating_expense)],
    ['利润总额', m2(p.totalProfit)],
    ['减：所得税费用', m2(c.income_tax)],
    ['净利润-财务口径（含折摊）', m2(p.netFinance)],
    ['净利润-分红口径（不含折摊）', m2(p.netDividend)],
  ];
}
const PL_MONTH_RE = /^\d{4}-\d{2}$/;
const validMonth = v => PL_MONTH_RE.test(String(v || '')) ? String(v) : null;
const shanghaiDate = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const currentMonth = () => shanghaiDate().slice(0, 7);
const monthBounds = month => { const [y, m] = month.split('-').map(Number); const last = new Date(y, m, 0).getDate(); return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` }; };
const validMoney = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
// 月人力汇总：本店前厅/后厨按人按日自动算；总部按活跃门店数平摊。
async function computeLaborMonth(storeId, month) {
  const { from, to } = monthBounds(month);
  const staffRows = await q("SELECT id,store_id,name,`group`,employment_type,monthly_base,workdays_per_month,position,enabled FROM staff WHERE enabled=1");
  const hoursRows = await q("SELECT staff_id,DATE_FORMAT(work_date,'%Y-%m-%d') AS work_date,hours FROM work_hours WHERE work_date BETWEEN ? AND ?", [from, to]);
  const hoursByStaff = new Map();
  for (const h of hoursRows) { const list = hoursByStaff.get(Number(h.staff_id)) || []; list.push({ date: String(h.work_date).slice(0, 10), hours: Number(h.hours || 0) }); hoursByStaff.set(Number(h.staff_id), list); }
  const storeCount = Number((await q("SELECT COUNT(*) AS count FROM stores WHERE status='active'"))[0]?.count || 0);
  const perStaff = staffRows.map(s => {
    const days = (hoursByStaff.get(Number(s.id)) || []).map(d => ({ date: d.date, hours: d.hours, wage: calcDailyWage(s, d.hours) }));
    return { staffId: s.id, storeId: s.store_id, name: s.name, group: s.group, employmentType: s.employment_type, position: s.position, days, dayCount: days.length, monthTotal: round2(days.reduce((a, d) => a + Number(d.wage || 0), 0)) };
  });
  const hqStaff = perStaff.filter(x => x.storeId === null);
  const hqTotal = round2(hqStaff.reduce((a, x) => a + x.monthTotal, 0));
  if (storeId === null) {
    return { staff: hqStaff, hqStaff, groupTotals: { front: 0, kitchen: 0, hq: hqTotal }, hqApportioned: 0, grandTotal: hqTotal, storeCount, staffCount: hqStaff.filter(x => x.dayCount > 0).length, dayCount: hqStaff.reduce((a, x) => a + x.dayCount, 0) };
  }
  const staff = perStaff.filter(x => Number(x.storeId) === Number(storeId));
  const sumGroup = g => round2(staff.filter(x => x.group === g).reduce((a, x) => a + x.monthTotal, 0));
  const front = sumGroup('front'), kitchen = sumGroup('kitchen');
  const hqApportioned = storeCount > 0 ? round2(hqTotal / storeCount) : 0;
  return { staff, hqStaff, groupTotals: { front, kitchen, hq: hqTotal }, hqApportioned, grandTotal: round2(front + kitchen + hqApportioned), storeCount, staffCount: staff.filter(x => x.dayCount > 0).length, dayCount: staff.reduce((a, x) => a + x.dayCount, 0) };
}
function plStoreScope(req, res, requested) {
  if (req.user.role === 'store') return Number(req.user.storeId);
  const id = Number(requested);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: '请选择门店' }); return null; }
  return id;
}
const AUDIT_RETENTION_LIMIT = 5000;
let auditWrites = 0;
async function trimAuditLogs() {
  if (++auditWrites % 50 !== 0) return;
  const oldRows = await q('SELECT id FROM audit_logs ORDER BY id DESC LIMIT 100000 OFFSET ?', [AUDIT_RETENTION_LIMIT]);
  if (!oldRows.length) return;
  const ids = oldRows.map(x => x.id);
  await execSql(`DELETE FROM audit_logs WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
}
async function log(req, action, entity, entityId, detail = {}) {
  await execSql('INSERT INTO audit_logs(user_id,action,entity,entity_id,detail) VALUES(?,?,?,?,?)', [req.user?.id || null, action, entity, String(entityId ?? ''), JSON.stringify(detail)]);
  await trimAuditLogs();
}
function changed() { io.emit('data:changed', { at: new Date().toISOString() }); }

/* V5.3.30 · 小镇建筑种子：8 栋真实建筑 + 19 栋装饰建筑（与空间 DYN_DEFAULTS 一致）。
   坐标系改成等距瓦片：库里格子 = 瓦片 ×2（1 格 = 半个瓦片 32×16 像素）。
   8 栋真实建筑的 businessId 与相对位置不变；已按 V5.3.29 旧单位（1 格 = 10 世界像素）
   入库的行，由下面的旧值守卫换算成新坐标——用户自己拖动过的行（坐标已不是旧种子值）
   一律不动。装饰建筑没有 businessId。只做加法：已存在的 building_id 跳过，绝不改 stores 表与任何业务数据。 */
async function seedTownBuildings() {
  const [[has]] = await pool.query("SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='town_buildings'");
  if (!Number(has.count)) return;
  const have = new Set((await q('SELECT building_id FROM town_buildings')).map(r => r.building_id));
  const put = async (bid, asset, name, cat, gx, gy, sw, sh, biz) => {
    if (have.has(bid)) return;
    await execSql('INSERT INTO town_buildings(building_id,asset_id,name,category,grid_x,grid_y,size_w,size_h,business_id,visible,status) VALUES(?,?,?,?,?,?,?,?,?,1,?)', [bid, asset, name, cat, gx, gy, sw, sh, biz, 'active']);
    have.add(bid);
  };
  /* 8 栋真实建筑：旧坐标 → 新坐标（半格）的守卫换算，只动仍是旧种子值的行 */
  const move = async (bid, ogx, ogy, ngx, ngy) => {
    await execSql('UPDATE town_buildings SET grid_x=?,grid_y=? WHERE building_id=? AND grid_x=? AND grid_y=?', [ngx, ngy, bid, ogx, ogy]);
  };
  await move('b-hq', 18, 33, 7, 6);
  await move('b-factory', 102, 32, 27, 6);
  await put('b-hq', 'hq', '总部大楼', '品牌总部', 7, 6, 9, 2, null);
  await put('b-factory', 'factory', '中央工厂', '中央工厂', 27, 6, 8, 2, null);
  const stores = await q("SELECT id,name FROM stores WHERE status='active' ORDER BY id");
  /* 门店槽位（瓦片×2）：旗舰 (15.2,8.4)，其余按小序号取下表 */
  const SLOTS = [{x:5,y:31},{x:12,y:40},{x:23,y:40},{x:30,y:31},{x:5,y:17}];
  const OLD_SLOTS = [{x:17,y:70},{x:47,y:75},{x:77,y:70},{x:107,y:75},{x:135,y:70},{x:15,y:43},{x:140,y:43},{x:77,y:90}];
  const SLOT_FW = [4,4,4,4,5];
  const flagIdx = stores.findIndex(x => String(x.name || '').includes('奥莱'));
  for (let i = 0; i < stores.length; i++) {
    const st = stores[i];
    const isFlag = i === flagIdx;
    const smallIdx = flagIdx < 0 ? i : (i < flagIdx ? i : i - 1);
    const si = ((smallIdx % 5) + 5) % 5;
    const sl = isFlag ? {x:30,y:17} : SLOTS[si];
    const osl = OLD_SLOTS[i % OLD_SLOTS.length];
    const asset = isFlag ? 'flagship' : 'store-' + (si + 1);
    await move('b-store-' + st.id, osl.x, osl.y, sl.x, sl.y);
    await put('b-store-' + st.id, asset, st.name, '品牌门店', sl.x, sl.y, isFlag ? 7 : SLOT_FW[si], 2, st.id);
  }
  /* 19 栋装饰建筑（与空间 DYN_DEFAULTS 一致；无 businessId；坐标为瓦片×2） */
  const deco = [
    ['dyn-r1', 'city-craftsman-blue', '蓝墙工匠小屋', '住宅建筑', 36, 5, 7, 2],
    ['dyn-r2', 'city-colonial-red', '红砖住宅', '住宅建筑', 46, 8, 7, 2],
    ['dyn-r3', 'city-craftsman-tan', '米色工匠小屋', '住宅建筑', 36, 14, 7, 2],
    ['dyn-r4', 'city-colonial-blue', '蓝板住宅', '住宅建筑', 46, 16, 7, 2],
    ['dyn-r5', 'city-ranch-white', '白墙别墅', '住宅建筑', 35, 46, 10, 2],
    ['dyn-r6', 'city-ranch-sage', '灰绿别墅', '住宅建筑', 47, 38, 10, 2],
    ['dyn-c1', 'city-shop-brick', '街角咖啡馆（装饰）', '商业建筑', 24, 50, 8, 2],
    ['dyn-c2', 'city-shop-buff', '社区便利店（装饰）', '商业建筑', 34, 50, 8, 2],
    ['dyn-c3', 'city-shop-cream', '甜品小店（装饰）', '商业建筑', 46, 49, 8, 2],
    ['dyn-i1', 'city-gas-blue', '配送加油站', '配送中心', 37, 33, 10, 2],
    ['dyn-n1', 'city-ranch-red', '红砖别墅', '住宅建筑', 53, 30, 10, 2],
    ['dyn-n2', 'city-shop-red', '红砖街角店（装饰）', '商业建筑', 53, 10, 8, 2],
    ['dyn-s1', 'city-colonial-white', '白板住宅', '住宅建筑', 49, 61, 7, 2],
    ['dyn-s2', 'city-craftsman-olive', '橄榄工匠小屋', '住宅建筑', 37, 62, 7, 2],
    ['dyn-s3', 'city-shop-apt', '公寓商铺（装饰）', '商业建筑', 24, 61, 8, 2],
    ['dyn-s4', 'city-ranch-buff', '米黄别墅', '住宅建筑', 11, 62, 10, 2],
    ['dyn-s5', 'city-colonial-yellow', '黄板住宅', '住宅建筑', 54, 72, 7, 2],
    ['dyn-s6', 'city-ranch-blue', '蓝板别墅', '住宅建筑', 17, 72, 10, 2],
    ['dyn-s7', 'city-gas-green', '城南配送加油站', '配送中心', 41, 73, 10, 2]
  ];
  for (const [bid, asset, name, cat, gx, gy, sw, sh] of deco) await put(bid, asset, name, cat, gx, gy, sw, sh, null);
}
async function migrateAndSeed() {
  await execSql('CREATE TABLE IF NOT EXISTS schema_migrations (id VARCHAR(120) PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  const [[done]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['001_initial']);
  if (!done) {
    const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/001_initial.sql'), 'utf8');
    for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) {
      if (!statement.toLowerCase().startsWith('create table if not exists schema_migrations')) await execSql(statement);
    }
    await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['001_initial']);
  }
  const stores = await q('SELECT id FROM stores WHERE name=? LIMIT 1', ['咸阳店']);
  let storeId = stores[0]?.id;
  if (!storeId) storeId = (await execSql('INSERT INTO stores(name,address,login_code,manager_name) VALUES(?,?,?,?)', ['咸阳店', '咸阳市', 'BAKE2024', '李店长'])).insertId;
  if (!(await q("SELECT id FROM users WHERE name=? AND role='store' LIMIT 1", ['李店长'])).length) await execSql("INSERT INTO users(name,store_id,role) VALUES(?,?, 'store')", ['李店长', storeId]);
  const hash = await bcrypt.hash('oneira2026', 10);
  const [[reportNameColumn]] = await pool.query("SELECT COUNT(*) AS count FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='daily_reports' AND column_name='submitted_by_name'");
  if (!Number(reportNameColumn.count)) await execSql('ALTER TABLE daily_reports ADD COLUMN submitted_by_name VARCHAR(120) NULL AFTER submitted_by');
  if (!(await q("SELECT id FROM users WHERE name='运营' AND role='ops' LIMIT 1")).length) await execSql("INSERT INTO users(name,role,password_hash) VALUES('运营','ops',?)", [hash]);
  if (!(await q("SELECT id FROM users WHERE name='管理员' AND role='admin' LIMIT 1")).length) await execSql("INSERT INTO users(name,role,password_hash) VALUES('管理员','admin',?)", [hash]);
  const [[reviewMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['002_reviews_annotations']);
  if (!reviewMigration) {
    const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/002_reviews_annotations.sql'), 'utf8');
    for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement);
    await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['002_reviews_annotations']);
  }
  if (!Number((await q('SELECT COUNT(*) AS count FROM report_fields'))[0].count)) await execSql("INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order) VALUES ('营业额','revenue','number','元',1,1),('客单量','orders','number','单',1,2),('损耗率','wasteRate','number','%',1,3),('会员新增','members','number','人',0,4)");
  const [[rankingMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['003_ranking_ai']);
  if (!rankingMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/003_ranking_ai.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement); await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['003_ranking_ai']); }
  const [[orderingMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['004_ordering_system']);
  if (!orderingMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/004_ordering_system.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement); await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['004_ordering_system']); }
  const [[receivedGoalMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['005_received_goals']);
  if (!receivedGoalMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/005_received_goals.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement); await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['005_received_goals']); }
  const [[auditMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['006_audit_retention']);
  if (!auditMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/006_audit_retention.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate key name/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['006_audit_retention']); }
  const [[goalVersionMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['007_goal_versions_lock']);
  if (!goalVersionMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/007_goal_versions_lock.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement); await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['007_goal_versions_lock']); }
  const [[exceptionMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['008_operational_exceptions']);
  if (!exceptionMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/008_operational_exceptions.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) await execSql(statement); await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['008_operational_exceptions']); }
  const [[weeklyReportMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['009_weekly_report_metrics']);
  if (!weeklyReportMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/009_weekly_report_metrics.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate column name/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['009_weekly_report_metrics']); }
  const [[plLaborMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['010_pl_labor']);
  if (!plLaborMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/010_pl_labor.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['010_pl_labor']); }
  const [[reportWxMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['012_report_weather']);
  if (!reportWxMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/012_report_weather.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['012_report_weather']); }
  /* V5.3.18 · 迁移 013：预判表 pl_forecasts（损益表逐项百分比预判 + 锁定） */
  const [[plForecastMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['013_pl_forecasts']);
  if (!plForecastMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/013_pl_forecasts.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['013_pl_forecasts']); }
  /* V5.3.19 · 门店经纬度进库（不再写死在前端 STORES_GEO 里）：新店在管理后台填城市/经纬度即上地图、有天气 */
  const [[storeGeoMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['014_store_geo']);
  if (!storeGeoMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/014_store_geo.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['014_store_geo']); }
  /* V5.3.21 · 日报加“生产报损”字段（productionWaste）：不进 report_fields 模板的话，前端 fieldMeta 会把它隐藏，所以迁移里一并写入模板并启用 */
  const [[prodWasteFieldMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['015_production_waste_field']);
  if (!prodWasteFieldMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/015_production_waste_field.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['015_production_waste_field']); }
  /* V5.3.29 · 迁移 016：小镇建筑表 town_buildings（动态建筑管理；buildingId 与 businessId 分离；
     business_id 不设强制外键——删建筑行时绝不牵连 stores 表） */
  const [[townBldMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['016_town_buildings']);
  if (!townBldMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/016_town_buildings.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['016_town_buildings']); }
  /* V5.3.30 · 迁移 017：小镇坐标系换成等距瓦片（1 格 = 半个瓦片）；8 栋真实建筑由种子守卫换算，
     这里只换算管理员在 V5.3.29 里新建的其他建筑行（见 017 文件头注释） */
  const [[townLayoutMigration]] = await pool.query('SELECT id FROM schema_migrations WHERE id=?', ['017_town_layout']);
  if (!townLayoutMigration) { const sql = await (await import('fs/promises')).readFile(path.join(__dirname, 'db/migrations/017_town_layout.sql'), 'utf8'); for (const statement of sql.split(';').map(x => x.trim()).filter(Boolean)) { try { await execSql(statement); } catch (error) { if (!/Duplicate/i.test(error.message)) throw error; } } await execSql('INSERT INTO schema_migrations(id) VALUES(?)', ['017_town_layout']); }
  await seedTownBuildings();
  await seedOrderingCatalog();
}

const DEFAULT_ORDERING_CATEGORIES = [
  ['DM','丹麦/可颂类',10],['TS','吐司类',20],['RO','软欧/碱水类',30],['DT','蛋挞类',40],['CK','蛋糕/甜点类',50],['CK3','3寸小蛋糕类',60],['QT','其他',90]
];
const DEFAULT_ORDERING_PRODUCTS = [
  ['YL-001','原味可颂','DM','个',12],['YL-002','热狗可颂','DM','个',16.8],['YL-003','丹麦巧克力碱水结','DM','个',15.5],['YL-004','脏脏包','DM','个',15],['YL-005','德式丹麦肠','DM','个',16],['YL-006','海螺卷','DM','个',10.5],['YL-007','开心果海螺卷','DM','个',12],['YL-008','丹麦辣条碱水结','DM','个',12],['YL-009','树莓开心果蛋挞','DT','个',13.8],['YL-010','丹麦国王塔','DM','个',12],['YL-011','猪肉脯吐司','TS','个',21],['YL-012','红豆肉松吐司','TS','个',22],['YL-013','海盐生吐司','TS','个',16],['YL-014','拉丝麻薯菠萝包','DM','个',12.8],['YL-015','芝士肉松圈','RO','个',13.8],['YL-016','芋泥肉松','RO','个',12.8],['YL-017','黑金碱水球','RO','个',12.8],['YL-018','香肠芝士碱水球','RO','个',12.8],['YL-019','巧克力碱水贝果','RO','个',12.8],['YL-020','帕斯雀牛肉贝果','RO','个',13.8],['YL-021','黑椒牛肉法棍','RO','个',18],['YL-022','核桃马里奥','RO','个',16.9],['YL-023','开心果核桃马里奥','RO','个',16.9],['YL-024','蓝莓乳酪','RO','个',20],['YL-025','墨鱼芝士肠','RO','个',16],['YL-026','辣椒圈碱水香肠','RO','个',16],['YL-027','蔓越莓坚果','RO','个',18],['YL-028','坚果乳酪大满贯','RO','个',20],['YL-029','全麦核桃','RO','个',15],['YL-030','蓝莓提拉米苏','CK','个',27],['YL-031','原味提拉米苏','CK','个',25],['YL-032','芒果提拉米苏','CK','个',25],['YL-033','梦龙巧克力','CK','个',29.5],['YL-034','开心果树莓巴斯克','CK','个',26],['YL-035','香柠酸奶巴斯克','CK','个',26],['YL-036','黑巧蓝莓巴斯克','CK','个',26],['YL-037','奥利奥便当盒','CK','盒',19.9],['YL-038','巧克力便当盒','CK','盒',22.5],['YL-039','茉莉桃桃','CK3','个',26],['YL-040','柠柠青提','CK3','个',28],['YL-041','蓝莓假日','CK3','个',28],['YL-042','榴莲芒果','CK3','个',33]
];
async function seedOrderingCatalogForStore(storeId) {
  const [[existing]] = await pool.query('SELECT COUNT(*) AS count FROM ordering_products WHERE store_id=?', [storeId]);
  if (Number(existing.count)) return;
  const categoryIds = {};
  for (const [code,name,sort] of DEFAULT_ORDERING_CATEGORIES) { const r = await execSql('INSERT INTO ordering_categories(store_id,category_code,name,sort_order) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id),name=VALUES(name),sort_order=VALUES(sort_order)', [storeId,code,name,sort]); categoryIds[code] = r.insertId; }
  for (let i=0;i<DEFAULT_ORDERING_PRODUCTS.length;i++) { const [sku,name,code,unit,price]=DEFAULT_ORDERING_PRODUCTS[i]; await execSql('INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order) VALUES(?,?,?,?,?,?,?)', [storeId,categoryIds[code],sku,name,unit,price,i+1]); }
}
async function seedOrderingCatalog() { const stores = await q("SELECT id FROM stores WHERE status='active' ORDER BY id"); for (const store of stores) await seedOrderingCatalogForStore(store.id); }
app.get('/api/health', async (_req, res) => { try { await q('SELECT 1 AS ok'); res.json({ ok: true, version: '5.3.46-manus-space', service: 'oneira-workbench' }); } catch { res.status(503).json({ ok: false }); } });
/* V5.3.2 · 天气服务端代理：浏览器不直连 Open-Meteo（国内门店手机可能打不开），由服务端代请求
   免费接口（无 Key、无密钥），8 秒超时，10 分钟内存缓存；失败返回 502，前端失败时隐藏天气 chip。 */
const WX_CACHE = new Map();
/* V5.3.23 · 天气预报取数（/api/weather 与报货建议共用同一份 10 分钟缓存）：失败返回 null，不抛错 */
async function getWxForecast(lat, lon, city) {
  const key = lat + ',' + lon + (city ? ':' + city : '');
  const cached = WX_CACHE.get(key);
  if (cached && Date.now() - cached.at < 600000) return cached.data;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon + '&current=temperature_2m,weather_code&daily=weather_code&timezone=Asia%2FShanghai&forecast_days=7';
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    const d = await r.json();
    const out = { current: d.current || null, daily: d.daily || null };
    if (!out.current && !out.daily) return null;
    WX_CACHE.set(key, { at: Date.now(), data: out });
    return out;
  } catch { return null; }
  finally { clearTimeout(timer); }
}
app.get('/api/weather', async (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return res.status(400).json({ error: '经纬度参数无效' });
  const city = String(req.query.city || '').slice(0, 40);
  const out = await getWxForecast(lat, lon, city);
  if (!out) return res.status(502).json({ error: '天气服务暂不可用' });
  res.json(out);
});
app.get('/api/sync/version', (_req, res) => res.json({ at: new Date().toISOString() }));
app.get('/api/public/stores', async (_req, res) => res.json(await q("SELECT id,name FROM stores WHERE status='active' ORDER BY id")));
app.post('/api/auth/store-login', async (req, res) => { const storeName = String(req.body.storeName || '').trim(); const name = String(req.body.name || '').trim().slice(0, 120); const code = String(req.body.code || '').trim(); if (!storeName || !code || !name) return res.status(400).json({ error: '请选择门店并填写本次提交姓名和门店口令' }); const rows = await q("SELECT s.id AS store_id,s.name AS store_name,u.id AS user_id FROM stores s LEFT JOIN users u ON u.store_id=s.id AND u.role='store' WHERE s.name=? AND s.login_code=? AND s.status='active' ORDER BY u.id LIMIT 1", [storeName, code]); if (!rows.length) return res.status(401).json({ error: '门店或口令错误' }); const identity = { id: rows[0].user_id || null, name, role: 'store', store_id: rows[0].store_id, store_name: rows[0].store_name }; const token = sign(identity); res.json({ token, user: { id: identity.id, name, role: 'store', storeId: identity.store_id, storeName: identity.store_name } }); });
app.post('/api/auth/staff-login', async (req, res) => { const { name, password, role } = req.body; const rows = await q('SELECT * FROM users WHERE name=? AND role=?', [name, role]); if (!rows.length || !(await bcrypt.compare(password || '', rows[0].password_hash || ''))) return res.status(401).json({ error: '账号或密码错误' }); const token = sign(rows[0]); res.json({ token, user: { id: rows[0].id, name: rows[0].name, role: rows[0].role } }); });
app.post('/api/auth/verify-password', auth(['store','ops','admin']), verifyActionPassword, (_req,res) => res.json({ ok:true }));
app.get('/api/me', auth(), async (req, res) => { let store=null; if (req.user.storeId) { const rows=await q('SELECT id,name,city,lat,lng FROM stores WHERE id=?', [req.user.storeId]); if (rows[0]) store={id:rows[0].id,name:rows[0].name,city:rows[0].city||'',lat:rows[0].lat,lng:rows[0].lng}; } res.json({ user: {...req.user, store} }); });

app.get('/api/stores', auth(['ops', 'admin']), async (_req, res) => res.json(await q('SELECT id,name,address,city,lat,lng,manager_name,status,created_at FROM stores ORDER BY id')));
app.post('/api/stores', auth(['admin']), async (req, res) => { const { name, address = '', managerName = '', code, city = '', lat = null, lng = null } = req.body; if (!name || !code) return res.status(400).json({ error: '门店名称和口令必填' }); const cityV=String(city||'').trim().slice(0,60); const latV=lat===null||lat===''||lat===undefined?null:Number(lat); const lngV=lng===null||lng===''||lng===undefined?null:Number(lng); if ((latV!==null&&(!Number.isFinite(latV)||latV<-90||latV>90))||(lngV!==null&&(!Number.isFinite(lngV)||lngV<-180||lngV>180))) return res.status(400).json({ error: '经纬度无效' }); const r = await execSql('INSERT INTO stores(name,address,city,lat,lng,manager_name,login_code) VALUES(?,?,?,?,?,?,?)', [name, address, cityV, latV, lngV, managerName, code]); await seedOrderingCatalogForStore(r.insertId); if (managerName) await execSql("INSERT INTO users(name,store_id,role) VALUES(?,?, 'store')", [managerName, r.insertId]); await log(req, 'create', 'stores', r.insertId, { name }); changed(); res.json({ id: r.insertId, name, address, city: cityV, lat: latV, lng: lngV, manager_name: managerName, status: 'active' }); });
app.patch('/api/stores/:id', auth(['admin']), async (req, res) => { const { name = null, address = null, managerName = null, code = null, status = null, city = null, lat = null, lng = null } = req.body; const cityV=city===null||city===undefined?null:String(city).trim().slice(0,60); const latV=lat===null||lat===''||lat===undefined?null:Number(lat); const lngV=lng===null||lng===''||lng===undefined?null:Number(lng); if ((latV!==null&&(!Number.isFinite(latV)||latV<-90||latV>90))||(lngV!==null&&(!Number.isFinite(lngV)||lngV<-180||lngV>180))) return res.status(400).json({ error: '经纬度无效' }); await execSql('UPDATE stores SET name=COALESCE(?,name),address=COALESCE(?,address),city=COALESCE(?,city),lat=COALESCE(?,lat),lng=COALESCE(?,lng),manager_name=COALESCE(?,manager_name),login_code=COALESCE(?,login_code),status=COALESCE(?,status) WHERE id=?', [name, address, cityV, latV, lngV, managerName, code, status, req.params.id]); if (managerName) await execSql("UPDATE users SET name=? WHERE store_id=? AND role='store'", [managerName, req.params.id]); await log(req, 'update', 'stores', req.params.id, { changed: req.body }); changed(); res.json((await q('SELECT * FROM stores WHERE id=?', [req.params.id]))[0]); });
app.delete('/api/stores/:id', auth(['admin']), verifyActionPassword, async (req, res) => { if (req.body.confirm !== 'DELETE') return res.status(400).json({ error: '需要二次确认' }); await execSql("UPDATE stores SET status='archived' WHERE id=?", [req.params.id]); await log(req, 'archive', 'stores', req.params.id); changed(); res.json({ ok: true }); });
/* V5.3.30 · 小镇建筑管理 API：buildingId（地图实例）与 businessId（业务门店）严格分离。
   删除只删 town_buildings 这一行，绝不碰 stores / daily_reports / 员工 / 报货 / 损益等业务表。
   重叠检查看落地点矩形：中心锚点，宽 size_w、深 size_h（半格），两矩形相交即重叠；
   高楼在画面上前后遮挡是等距排序的正常效果，不算重叠；种子里的 27 栋建筑落地点互不重叠。 */
const TOWN_BUILD_CATEGORIES = ['品牌门店','品牌总部','中央工厂','分公司','分厂','仓库','配送中心','办公楼','培训中心','商业建筑','住宅建筑','公共设施','装饰建筑'];
const TOWN_BUILD_ASSETS = ['hq','factory','flagship','store-1','store-2','store-3','store-4','store-5','city-ranch-buff','city-ranch-white','city-ranch-red','city-ranch-blue','city-ranch-sage','city-colonial-white','city-colonial-red','city-colonial-yellow','city-colonial-blue','city-craftsman-tan','city-craftsman-olive','city-craftsman-blue','city-shop-brick','city-shop-buff','city-shop-cream','city-shop-red','city-shop-apt','city-shop-civic','city-gas-blue','city-gas-green'];
const townBuildingRow = r => ({ id: r.building_id, buildingId: r.building_id, assetId: r.asset_id, name: r.name, displayName: r.display_name || r.name, category: r.category, gridX: Number(r.grid_x), gridY: Number(r.grid_y), sizeW: Number(r.size_w), sizeH: Number(r.size_h), rotation: r.rotation == null ? null : Number(r.rotation), businessId: r.business_id == null ? null : Number(r.business_id), visible: Number(r.visible) === 1, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at });
async function townBuildingOverlap(excludeId, gx, gy, sw, sh) {
  const rows = await q("SELECT building_id,name FROM town_buildings WHERE building_id<>? AND visible=1 AND status<>'hidden' AND grid_x - size_w/2 < ? AND grid_x + size_w/2 > ? AND grid_y - size_h < ? AND grid_y > ?", [excludeId || '', gx + sw / 2, gx - sw / 2, gy, gy - sh]);
  return rows[0] || null;
}
function townBuildingValidate(b, partial = false) {
  const need = (k, msg) => { if (!partial && (b[k] === undefined || b[k] === null || b[k] === '')) return msg; return null; };
  let e;
  if ((e = need('building_id', '建筑 ID 必填'))) return e;
  if (b.building_id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(b.building_id))) return '建筑 ID 只能用字母、数字、-、_，以字母或数字开头';
  if ((e = need('name', '建筑名称必填'))) return e;
  if (b.name !== undefined && String(b.name).trim().length > 80) return '建筑名称不能超过 80 字';
  if (b.display_name !== undefined && b.display_name !== null && String(b.display_name).trim().length > 80) return '显示名称不能超过 80 字';
  if ((e = need('category', '建筑分类必填'))) return e;
  if (b.category !== undefined && !TOWN_BUILD_CATEGORIES.includes(b.category)) return '建筑分类不在 13 类列表内';
  if ((e = need('asset_id', '建筑外观必填'))) return e;
  if (b.asset_id !== undefined && !TOWN_BUILD_ASSETS.includes(b.asset_id)) return '建筑外观不在素材库内';
  /* V5.3.30 · 格子单位是半个等距瓦片：X -16~76（西边公园到东区），Y 0~90（可向南扩建） */
  if (b.grid_x !== undefined && (!Number.isInteger(Number(b.grid_x)) || Number(b.grid_x) < -16 || Number(b.grid_x) > 76)) return '地图位置 X 必须是 -16~76 的整数格子';
  if (b.grid_y !== undefined && (!Number.isInteger(Number(b.grid_y)) || Number(b.grid_y) < 0 || Number(b.grid_y) > 90)) return '地图位置 Y 必须是 0~90 的整数格子';
  for (const k of ['size_w','size_h']) { if (b[k] !== undefined && (!Number.isInteger(Number(b[k])) || Number(b[k]) < 1 || Number(b[k]) > 38)) return '建筑尺寸必须是 1~38 的整数格子'; }
  if (b.rotation !== undefined && b.rotation !== null && (!Number.isInteger(Number(b.rotation)) || Number(b.rotation) < 0 || Number(b.rotation) > 3)) return '朝向必须是 0~3 的整数（仅素材支持时有效）';
  if (b.business_id !== undefined && b.business_id !== null && b.business_id !== '' && !Number.isInteger(Number(b.business_id))) return '业务 ID 必须是门店表里的整数 ID';
  if (b.status !== undefined && !['active','closed','hidden'].includes(b.status)) return '状态只能是 active / closed / hidden';
  return null;
}
app.get('/api/town/buildings', auth(), async (_req, res) => {
  try { res.json((await q('SELECT * FROM town_buildings ORDER BY grid_y,grid_x')).map(townBuildingRow)); }
  catch (e) { res.status(500).json({ error: '小镇建筑表未就绪（迁移 016 未执行），请重新发布后重试' }); }
});
app.post('/api/town/buildings', auth(['admin']), async (req, res) => {
  const b = req.body || {};
  const err = townBuildingValidate(b); if (err) return res.status(400).json({ error: err });
  if ((await q('SELECT building_id FROM town_buildings WHERE building_id=?', [b.building_id]))[0]) return res.status(409).json({ error: '建筑 ID 已存在：' + b.building_id });
  const biz = (b.business_id === null || b.business_id === undefined || b.business_id === '') ? null : Number(b.business_id);
  if (biz !== null && !(await q('SELECT id FROM stores WHERE id=?', [biz]))[0]) return res.status(400).json({ error: '业务 ID 不存在：门店 ' + biz + ' 不在门店表里，请先在系统管理里新建门店' });
  const clash = await townBuildingOverlap('', Number(b.grid_x), Number(b.grid_y), Number(b.size_w), Number(b.size_h));
  if (clash) return res.status(409).json({ error: '该位置已被「' + clash.name + '」占用，请换个空地或扩建新区' });
  await execSql('INSERT INTO town_buildings(building_id,asset_id,name,display_name,category,grid_x,grid_y,size_w,size_h,rotation,business_id,visible,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', [b.building_id, b.asset_id, String(b.name).trim(), b.display_name == null || String(b.display_name).trim() === '' ? null : String(b.display_name).trim().slice(0,80), b.category, Number(b.grid_x), Number(b.grid_y), Number(b.size_w), Number(b.size_h), b.rotation == null ? null : Number(b.rotation), biz, b.visible === false ? 0 : 1, b.status || 'active']);
  await log(req, 'create', 'town_buildings', b.building_id, { name: b.name, category: b.category });
  changed();
  res.json(townBuildingRow((await q('SELECT * FROM town_buildings WHERE building_id=?', [b.building_id]))[0]));
});
app.put('/api/town/buildings/:id', auth(['admin']), async (req, res) => {
  const cur = (await q('SELECT * FROM town_buildings WHERE building_id=?', [req.params.id]))[0];
  if (!cur) return res.status(404).json({ error: '建筑不存在：' + req.params.id });
  const b = req.body || {};
  const err = townBuildingValidate(b, true); if (err) return res.status(400).json({ error: err });
  const biz = b.business_id === undefined ? (cur.business_id == null ? null : Number(cur.business_id)) : (b.business_id === null || b.business_id === '' ? null : Number(b.business_id));
  if (biz !== null && !(await q('SELECT id FROM stores WHERE id=?', [biz]))[0]) return res.status(400).json({ error: '业务 ID 不存在：门店 ' + biz + ' 不在门店表里' });
  const gx = b.grid_x === undefined ? Number(cur.grid_x) : Number(b.grid_x);
  const gy = b.grid_y === undefined ? Number(cur.grid_y) : Number(b.grid_y);
  const sw = b.size_w === undefined ? Number(cur.size_w) : Number(b.size_w);
  const sh = b.size_h === undefined ? Number(cur.size_h) : Number(b.size_h);
  const clash = await townBuildingOverlap(req.params.id, gx, gy, sw, sh);
  if (clash) return res.status(409).json({ error: '该位置已被「' + clash.name + '」占用，请换个空地或扩建新区' });
  await execSql('UPDATE town_buildings SET asset_id=COALESCE(?,asset_id),name=COALESCE(?,name),display_name=?,category=COALESCE(?,category),grid_x=?,grid_y=?,size_w=?,size_h=?,rotation=?,business_id=?,visible=?,status=COALESCE(?,status) WHERE building_id=?', [b.asset_id || null, b.name == null ? null : String(b.name).trim(), b.display_name === undefined ? cur.display_name : (b.display_name == null || String(b.display_name).trim() === '' ? null : String(b.display_name).trim().slice(0,80)), b.category || null, gx, gy, sw, sh, b.rotation === undefined ? cur.rotation : (b.rotation == null ? null : Number(b.rotation)), biz, b.visible === undefined ? cur.visible : (b.visible === false ? 0 : 1), b.status || null, req.params.id]);
  await log(req, 'update', 'town_buildings', req.params.id, { changed: b });
  changed();
  res.json(townBuildingRow((await q('SELECT * FROM town_buildings WHERE building_id=?', [req.params.id]))[0]));
});
app.put('/api/town/buildings/:id/status', auth(['admin']), async (req, res) => {
  const cur = (await q('SELECT * FROM town_buildings WHERE building_id=?', [req.params.id]))[0];
  if (!cur) return res.status(404).json({ error: '建筑不存在：' + req.params.id });
  const st = req.body && req.body.status;
  if (!['active','closed','hidden'].includes(st)) return res.status(400).json({ error: '状态只能是 active（营业/显示）、closed（停业，保留建筑与业务数据）或 hidden（隐藏）' });
  await execSql('UPDATE town_buildings SET status=?,visible=? WHERE building_id=?', [st, st === 'hidden' ? 0 : 1, req.params.id]);
  await log(req, 'status', 'town_buildings', req.params.id, { status: st });
  changed();
  res.json(townBuildingRow((await q('SELECT * FROM town_buildings WHERE building_id=?', [req.params.id]))[0]));
});
app.delete('/api/town/buildings/:id', auth(['admin']), async (req, res) => {
  const cur = (await q('SELECT * FROM town_buildings WHERE building_id=?', [req.params.id]))[0];
  if (!cur) return res.status(404).json({ error: '建筑不存在：' + req.params.id });
  if (cur.business_id != null && !(req.body && req.body.confirmed === true)) return res.status(400).json({ error: '真实门店建筑删除需二次确认：删除只移除地图上的建筑，不会删除该门店的历史业务数据；如需停业请用“停业”操作。确认删除请再传 confirmed:true' });
  await execSql('DELETE FROM town_buildings WHERE building_id=?', [req.params.id]);
  await log(req, 'delete', 'town_buildings', req.params.id, { name: cur.name, businessId: cur.business_id });
  changed();
  res.json({ ok: true });
});
app.get('/api/users', auth(['admin']), async (_req, res) => res.json(await q("SELECT u.id,u.name,u.store_id,u.role,s.name AS store_name,u.created_at FROM users u LEFT JOIN stores s ON s.id=u.store_id WHERE u.role='store' ORDER BY s.id,u.id")));
app.get('/api/admin/accounts', auth(['admin']), async (_req,res) => res.json(await q("SELECT id,name,role,created_at FROM users WHERE role IN ('ops','admin') ORDER BY role,id")));
app.patch('/api/admin/accounts/:id', auth(['admin']), async (req,res) => { const rows=await q("SELECT id,name,role FROM users WHERE id=? AND role IN ('ops','admin')",[req.params.id]); if(!rows.length)return res.status(404).json({error:'账号不存在'}); const {name,password}=req.body; if(!String(name||'').trim())return res.status(400).json({error:'账号名称不能为空'}); if(password!==undefined && String(password).length<6)return res.status(400).json({error:'口令至少需要6位'}); const hash=password!==undefined?await bcrypt.hash(String(password),10):null; await execSql('UPDATE users SET name=?,password_hash=COALESCE(?,password_hash) WHERE id=?',[String(name).trim(),hash,req.params.id]); await log(req,'update','users',req.params.id,{name, passwordChanged: password!==undefined}); changed(); res.json((await q('SELECT id,name,role,created_at FROM users WHERE id=?',[req.params.id]))[0]); });
app.post('/api/users', auth(['admin']), async (req, res) => { const { name, storeId } = req.body; if (!name || !storeId) return res.status(400).json({ error: '姓名和门店必填' }); const r = await execSql("INSERT INTO users(name,store_id,role) VALUES(?,?, 'store')", [name, storeId]); await log(req, 'create', 'users', r.insertId, { name, storeId }); changed(); res.json({ id: r.insertId, name, store_id: storeId, role: 'store' }); });
app.delete('/api/users/:id', auth(['admin']), verifyActionPassword, async (req, res) => { if (req.body.confirm !== 'DELETE') return res.status(400).json({ error: '需要二次确认' }); await execSql("DELETE FROM users WHERE id=? AND role='store'", [req.params.id]); await log(req, 'delete', 'users', req.params.id); changed(); res.json({ ok: true }); });
app.get('/api/report-fields', auth(), async (_req, res) => res.json(await q('SELECT * FROM report_fields WHERE enabled=1 ORDER BY sort_order,id')));
app.put('/api/report-fields', auth(['admin']), async (req, res) => { if (req.body.password) { let passed=false; const rows=await q('SELECT password_hash FROM users WHERE id=? AND role=\'admin\'',[req.user.id]); if(rows.length) passed=await bcrypt.compare(String(req.body.password),rows[0].password_hash||''); if(!passed)return res.status(401).json({error:'身份口令错误'}); } const fields = req.body.fields || []; const keys = new Set(); for (const f of fields) { if (!f.label || !f.key || keys.has(f.key)) return res.status(400).json({ error: '日报字段名称或唯一键重复' }); keys.add(f.key); } await execSql('UPDATE report_fields SET enabled=0'); for (let i = 0; i < fields.length; i++) { const f = fields[i]; await execSql('INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order,enabled) VALUES(?,?,?,?,?,?,1) ON DUPLICATE KEY UPDATE label=VALUES(label),field_type=VALUES(field_type),unit=VALUES(unit),required=VALUES(required),sort_order=VALUES(sort_order),enabled=1', [f.label, f.key, f.field_type || 'number', f.unit || '', !!f.required, i + 1]); } await log(req, 'update', 'report_fields', 'all', { count: fields.length }); changed(); res.json({ ok: true }); });

app.get('/api/reports', auth(), async (req, res) => { const conditions = []; const params = []; if (req.user.role === 'store') { conditions.push('r.store_id=?'); params.push(req.user.storeId); } else if (req.query.storeId) { conditions.push('r.store_id=?'); params.push(req.query.storeId); } if (req.query.month) { conditions.push("DATE_FORMAT(r.report_date,'%Y-%m')=?"); params.push(req.query.month); } const rows = await q(`SELECT r.*,s.name AS store_name,COALESCE(r.submitted_by_name,u.name) AS submitter_name FROM daily_reports r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.submitted_by ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} ORDER BY r.report_date DESC,r.id DESC${req.user.role==='admin'&&!req.query.month?'':' LIMIT 500'}`, params); res.json(rows.map(r => ({ ...r, payload: json(r.payload) }))); });
app.delete('/api/reports/:id', auth(['store', 'admin']), verifyActionPassword, async (req, res) => { const rows=await q('SELECT id,store_id,report_date FROM daily_reports WHERE id=?',[req.params.id]); if(!rows.length)return res.status(404).json({error:'日报不存在'}); const r=rows[0]; if(req.user.role==='store'&&Number(r.store_id)!==Number(req.user.storeId))return res.status(403).json({error:'只能删除本门店日报'}); await inTransaction(async ({exec})=>{await exec('DELETE FROM daily_reports WHERE id=?',[r.id]);await exec("UPDATE tasks SET actual_value=0,status='pending' WHERE store_id=? AND task_date=?",[r.store_id,r.report_date]);}); await log(req,'delete','daily_reports',r.id,{storeId:r.store_id,date:r.report_date}); changed(); res.json({ok:true}); });
app.post('/api/reports', auth(['store','admin']), async (req,res) => { const storeId=req.user.role==='store'?req.user.storeId:Number(req.body.storeId); const {date,payload={}}=req.body; const _wx=req.body.weather&&typeof req.body.weather==='object'?req.body.weather:null;let wxCode=null,wxTemp=null,wxDesc=null;if(_wx){const _c=Number(_wx.code);if(Number.isInteger(_c)&&_c>=0&&_c<=99){wxCode=_c;const _t=Number(_wx.temp);if(Number.isFinite(_t))wxTemp=Math.round(_t*10)/10;if(typeof _wx.desc==='string'&&_wx.desc.trim())wxDesc=_wx.desc.trim().slice(0,20);}} if(!storeId||!date)return res.status(400).json({error:'缺少门店或日期'}); const required=await q('SELECT `key`,label,field_type FROM report_fields WHERE enabled=1 AND required=1'); const missing=required.filter(f=>payload[f.key]===undefined||payload[f.key]===null||String(payload[f.key]).trim()===''); if(missing.length)return res.status(400).json({error:'请填写必填项：'+missing.map(f=>f.label).join('、'),missing:missing.map(f=>f.key)}); const result=await inTransaction(async ({q:tq,exec})=>{const old=await tq('SELECT id,version FROM daily_reports WHERE store_id=? AND report_date=?',[storeId,date]);let reportId;if(old.length){reportId=old[0].id;await exec('UPDATE daily_reports SET payload=?,submitted_by=?,submitted_by_name=?,weather_code=COALESCE(?,weather_code),weather_temp=COALESCE(?,weather_temp),weather_desc=COALESCE(?,weather_desc),version=version+1 WHERE id=?',[JSON.stringify(payload),req.user.id||null,req.user.name,wxCode,wxTemp,wxDesc,reportId]);}else{reportId=(await exec('INSERT INTO daily_reports(store_id,report_date,submitted_by,submitted_by_name,payload,weather_code,weather_temp,weather_desc,version) VALUES(?,?,?,?,?,?,?,?,1)',[storeId,date,req.user.id||null,req.user.name,JSON.stringify(payload),wxCode,wxTemp,wxDesc])).insertId;}const revenue=reportRevenue(payload);await exec("UPDATE tasks SET actual_value=?,status=IF(? >= target_value,'done','pending') WHERE store_id=? AND task_date=?",[revenue,revenue,storeId,date]);return {reportId,updated:old.length>0};});await log(req,result.updated?'update':'create','daily_reports',result.reportId,{date});changed();res.json((await q('SELECT * FROM daily_reports WHERE id=?',[result.reportId]))[0]); });
app.get('/api/goals', auth(), async (req, res) => { const store = req.user.role === 'store' ? req.user.storeId : req.query.storeId; const month = req.query.month || currentMonth(); const params = [month]; let where = 'g.month=?'; if (store) { where += ' AND g.store_id=?'; params.push(store); } res.json(await q(`SELECT g.*,s.name AS store_name FROM monthly_goals g JOIN stores s ON s.id=g.store_id WHERE ${where} ORDER BY g.id`, params)); });
app.post('/api/goals', auth(['ops','admin']), async (req,res) => {
  const {storeId,month,goalValue,rule='average',title='实收金额目标',customTargets,locked=false,reason=''}=req.body;
  if(!storeId||!month||Number(goalValue)<=0)return res.status(400).json({error:'门店、月份、目标值必填'});
  const [y,m]=month.split('-').map(Number),days=new Date(y,m,0).getDate();
  const existing=(await q('SELECT * FROM monthly_goals WHERE store_id=? AND `month`=? AND goal_type=?',[storeId,month,'revenue']))[0];
  if(existing?.locked)return res.status(409).json({error:'该月目标已锁定，请先解锁后再修改'});
  let targets;
  const holidayWeights={'01-01':1.4,'02-15':2,'02-16':2,'02-17':2,'02-18':2,'02-19':2,'02-20':2,'02-21':2,'02-22':2,'02-23':2,'04-04':1.4,'04-05':1.4,'04-06':1.4,'05-01':1.6,'05-02':1.6,'05-03':1.6,'05-04':1.6,'05-05':1.6,'06-19':1.4,'06-20':1.4,'06-21':1.4,'09-25':1.4,'09-26':1.4,'09-27':1.4,'10-01':2,'10-02':2,'10-03':2,'10-04':2,'10-05':2,'10-06':2,'10-07':2};
  const makeupDays=new Set(['01-04','02-14','02-28','05-09','09-20','10-10']);
  if(rule==='custom'){if(!Array.isArray(customTargets)||customTargets.length!==days)return res.status(400).json({error:`自定义目标必须提供${days}天数据`});targets=customTargets.map(Number);if(targets.some(x=>!Number.isFinite(x)||x<0)||Math.abs(targets.reduce((a,b)=>a+b,0)-Number(goalValue))>0.01)return res.status(400).json({error:'每日目标之和必须等于月目标'});}else{const weights=Array.from({length:days},(_,i)=>{const key=`${String(m).padStart(2,'0')}-${String(i+1).padStart(2,'0')}`,dow=new Date(y,m-1,i+1).getDay();if(rule==='holidayWeight'&&makeupDays.has(key))return 1;if(rule==='holidayWeight'&&holidayWeights[key])return holidayWeights[key];return rule==='weekendWeight'&&[0,6].includes(dow)?1.5:1;});const sum=weights.reduce((a,b)=>a+b,0);targets=weights.map(w=>Number(goalValue)*w/sum);}
  const goal=await inTransaction(async ({q:tq,exec})=>{await exec('INSERT INTO monthly_goals(store_id,`month`,goal_type,goal_value,rule,created_by,version,locked) VALUES(?,?,?,?,?,?,1,?) ON DUPLICATE KEY UPDATE goal_value=VALUES(goal_value),rule=VALUES(rule),created_by=VALUES(created_by),version=version+1,locked=VALUES(locked)',[storeId,month,'revenue',goalValue,rule,req.user.id,locked?1:0]);const g=(await tq('SELECT * FROM monthly_goals WHERE store_id=? AND `month`=? AND goal_type=?',[storeId,month,'revenue']))[0];for(let d=1;d<=days;d++){const dt=`${month}-${String(d).padStart(2,'0')}`;await exec('INSERT INTO tasks(store_id,goal_id,title,target_value,unit,task_date) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE target_value=VALUES(target_value),title=VALUES(title)',[storeId,g.id,title,targets[d-1],'元',dt]);}await exec("UPDATE tasks t JOIN daily_reports r ON r.store_id=t.store_id AND r.report_date=t.task_date SET t.actual_value=COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.received')) AS DECIMAL(14,2)),0),t.status=IF(COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.received')) AS DECIMAL(14,2)),0)>=t.target_value,'done','pending') WHERE t.store_id=? AND t.task_date BETWEEN ? AND ?",[storeId,`${month}-01`,`${month}-${String(days).padStart(2,'0')}`]);await exec('INSERT INTO goal_versions(goal_id,store_id,`month`,version,goal_value,rule,snapshot,changed_by,reason) VALUES(?,?,?,?,?,?,?,?,?)',[g.id,storeId,month,g.version,goalValue,rule,JSON.stringify({targets,title,locked:Boolean(locked)}),req.user.id,String(reason||'')]);return g;});
  await log(req,'upsert','monthly_goals',goal.id,{month,goalValue,rule,locked:Boolean(locked),version:goal.version});changed();res.json(goal);
});
app.get('/api/goals/:id/versions', auth(['store','ops','admin']), async (req,res)=>{const params=[req.params.id];let scope='';if(req.user.role==='store'){scope=' AND v.store_id=?';params.push(req.user.storeId)}const rows=await q('SELECT v.*,s.name AS store_name,u.name AS changed_by_name FROM goal_versions v JOIN stores s ON s.id=v.store_id LEFT JOIN users u ON u.id=v.changed_by WHERE v.goal_id=?'+scope+' ORDER BY v.version DESC',params);res.json(rows)});
app.patch('/api/goals/:id/lock', auth(['ops','admin']), async (req,res)=>{const locked=req.body?.locked?1:0;await execSql('UPDATE monthly_goals SET locked=? WHERE id=?',[locked,req.params.id]);await log(req,'update','monthly_goals',req.params.id,{locked:Boolean(locked)});changed();res.json((await q('SELECT * FROM monthly_goals WHERE id=?',[req.params.id]))[0]||null)});
app.get('/api/tasks', auth(), async (req, res) => { const store = req.user.role === 'store' ? req.user.storeId : req.query.storeId; const month = req.query.month || currentMonth(); const params = [month]; let where = "DATE_FORMAT(t.task_date,'%Y-%m')=?"; if (store) { where += ' AND t.store_id=?'; params.push(store); } res.json(await q(`SELECT t.*,s.name AS store_name FROM tasks t JOIN stores s ON s.id=t.store_id WHERE ${where} ORDER BY t.task_date`, params)); });
app.patch('/api/tasks/:id', auth(['ops', 'admin']), async (req, res) => { const { targetValue, title } = req.body; if (targetValue !== undefined && Number(targetValue) < 0) return res.status(400).json({ error: '目标不能为负数' }); await execSql('UPDATE tasks SET target_value=COALESCE(?,target_value),title=COALESCE(?,title) WHERE id=?', [targetValue === undefined ? null : Number(targetValue), title || null, req.params.id]); await log(req, 'update', 'tasks', req.params.id, req.body); changed(); res.json((await q('SELECT * FROM tasks WHERE id=?', [req.params.id]))[0]); });

app.get('/api/ranking-metrics', auth(), async (_req,res)=>res.json(await q('SELECT * FROM ranking_metrics WHERE enabled=1 ORDER BY sort_order,id')));
app.put('/api/ranking-metrics', auth(['admin']), async (req,res)=>{const metrics=Array.isArray(req.body.metrics)?req.body.metrics:[];for(let i=0;i<metrics.length;i++){const m=metrics[i];if(!m.metric_key||!m.label||!m.source_key)return res.status(400).json({error:'排行名称和数据字段不能为空'});await execSql('INSERT INTO ranking_metrics(metric_key,label,unit,source_key,aggregation,enabled,sort_order) VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE label=VALUES(label),unit=VALUES(unit),source_key=VALUES(source_key),aggregation=VALUES(aggregation),enabled=VALUES(enabled),sort_order=VALUES(sort_order)',[m.metric_key,m.label,m.unit||'',m.source_key,m.aggregation||'sum',m.enabled!==false,i+1]);}await execSql('UPDATE ranking_metrics SET enabled=0 WHERE metric_key NOT IN ('+metrics.map(()=>'?').join(',')+')',metrics.map(m=>m.metric_key));await log(req,'update','ranking_metrics','all',{count:metrics.length});changed();res.json(await q('SELECT * FROM ranking_metrics WHERE enabled=1 ORDER BY sort_order,id'));});
app.get('/api/ai/settings', auth(['admin']), async (_req,res)=>{const r=(await q('SELECT id,endpoint,model,enabled,updated_at,IF(api_key IS NULL OR api_key="",0,1) AS has_key FROM ai_settings WHERE id=1'))[0];res.json(r||{id:1,endpoint:'',model:'',enabled:false,has_key:0});});
app.put('/api/ai/settings', auth(['admin']), async (req,res)=>{const {endpoint='',model='',apiKey,enabled=false}=req.body;if(endpoint&&!/^https?:\/\//i.test(endpoint))return res.status(400).json({error:'AI 接口必须是 http 或 https 地址'});const key=apiKey===undefined?null:String(apiKey||'');await execSql('INSERT INTO ai_settings(id,endpoint,model,api_key,enabled,updated_by) VALUES(1,?,?,?,?,?) ON DUPLICATE KEY UPDATE endpoint=VALUES(endpoint),model=VALUES(model),api_key=CASE WHEN ? IS NULL THEN api_key WHEN ?="" THEN NULL ELSE ? END,enabled=VALUES(enabled),updated_by=VALUES(updated_by)',[endpoint,model,key,!!enabled,req.user.id,apiKey===undefined?null:key,key,key,]);await log(req,'update','ai_settings','1',{endpoint,model,enabled,apiKeyChanged:apiKey!==undefined});changed();res.json({ok:true});});
app.post('/api/ai/analyze', auth(), async (req,res)=>{const cfg=(await q('SELECT * FROM ai_settings WHERE id=1'))[0]||{};const endpoint=cfg.endpoint||process.env.OPENAI_API_BASE||'';const key=cfg.api_key||process.env.OPENAI_API_KEY||'';const model=cfg.model||'gpt-4o-mini';if(!endpoint||!key||!cfg.enabled&&!(process.env.OPENAI_API_KEY&&process.env.OPENAI_API_BASE))return res.status(400).json({error:'AI 尚未配置或未启用'});const from=req.body.from||currentMonth()+'-01',to=req.body.to||shanghaiDate();const sid=req.user.role==='store'?req.user.storeId:(req.body.storeId||'all');const rows=await q(`SELECT r.report_date,s.name AS store_name,r.submitted_by_name,r.payload FROM daily_reports r JOIN stores s ON s.id=r.store_id WHERE r.report_date BETWEEN ? AND ? ${sid!=='all'?'AND r.store_id=?':''} ORDER BY r.report_date`,sid==='all'?[from,to]:[from,to,Number(sid)]);const prompt=String(req.body.prompt||'请分析经营趋势、异常指标、门店差异和下一步行动建议。');const data=rows.map(r=>({date:r.report_date,store:r.store_name,submitter:r.submitted_by_name,payload:json(r.payload)}));try{const rr=await fetch(endpoint.replace(/\/$/, '')+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},body:JSON.stringify({model,temperature:0.2,messages:[{role:'system',content:'你是ONEIRA烘焙连锁运营分析助手。只基于当前权限范围内的数据，使用简体中文，严格按四个标题输出：一、经营结论；二、异常指标；三、可能原因；四、建议动作。每条异常必须包含门店、日期、指标和数据依据；每条建议必须包含负责人和建议完成时间；数据不足时明确写‘数据不足’，不要编造。'},{role:'user',content:prompt+'\n数据：'+JSON.stringify(data)}]})});const out=await rr.json();if(!rr.ok)throw new Error(out.error?.message||'AI接口请求失败');res.json({content:out.choices?.[0]?.message?.content||'AI未返回分析结果',from,to,rows:data.length});}catch(e){res.status(502).json({error:'AI分析失败：'+e.message})}});
app.get('/api/analytics', auth(['store','ops', 'admin']), async (req, res) => {
  const rankingConfigs = await q('SELECT metric_key,source_key,aggregation FROM ranking_metrics WHERE enabled=1 ORDER BY sort_order,id');
  const requestedStore = req.user.role==='store' ? String(req.user.storeId) : (req.query.storeId || 'all');
  const now = new Date();
  const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
  const to = validDate(req.query.to) ? req.query.to : shanghaiDate();
  const from = validDate(req.query.from) ? req.query.from : `${to.slice(0, 7)}-01`;
  if (from > to) return res.status(400).json({ error: '开始日期不能晚于结束日期' });
  const params = [from, to];
  let filter = 'WHERE r.report_date BETWEEN ? AND ?';
  if (requestedStore && requestedStore !== 'all') { filter += ' AND r.store_id=?'; params.push(Number(requestedStore)); }
  const metric = req.query.metric || 'revenue';
  const totalRevenueSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.totalRevenue')) AS DECIMAL(14,4)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.revenue')) AS DECIMAL(14,4)),0)";
  const receivedAmountSql = `COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.received')) AS DECIMAL(14,4)),${totalRevenueSql}-COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0),0)`;
  const discountAmountSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0)";
  const trialAmountSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialAmount')) AS DECIMAL(14,4)),0)";
  const wasteAmountSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteAmount')) AS DECIMAL(14,4)),0)";
  const rateBaseSql = `(${trialAmountSql}+${wasteAmountSql}+${totalRevenueSql})`;
  const trialRateSql = `COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialRatio')) AS DECIMAL(14,4)),CASE WHEN ${rateBaseSql}>0 THEN ${trialAmountSql}/${rateBaseSql}*100 ELSE 0 END)`;
  const wasteRateSql = `COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteRatio')) AS DECIMAL(14,4)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteRate')) AS DECIMAL(14,4)),CASE WHEN ${rateBaseSql}>0 THEN ${wasteAmountSql}/${rateBaseSql}*100 ELSE 0 END)`;
  const byStore = await q(`SELECT r.store_id,s.name AS store_name,
    COUNT(*) AS report_days,
    COALESCE(SUM(COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.totalRevenue')) AS DECIMAL(14,2)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.revenue')) AS DECIMAL(14,2)))),0) AS revenue,
    COALESCE(SUM(${receivedAmountSql}),0) AS received,
    COALESCE(SUM(${discountAmountSql}),0) AS discounts,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.orders')) AS DECIMAL(14,2))),0) AS orders,
    COALESCE(AVG(${trialRateSql}),0) AS trial_rate,
    COALESCE(AVG(${wasteRateSql}),0) AS waste_rate,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.members')) AS DECIMAL(14,2))),0) AS members,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.onlineMeituanGroup')) AS DECIMAL(14,2))),0) AS ch_meituanGroup,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.onlineMeituanDelivery')) AS DECIMAL(14,2))),0) AS ch_meituanDelivery,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.onlineDouyinGroup')) AS DECIMAL(14,2))),0) AS ch_douyinGroup,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.onlineTaobaoFlash')) AS DECIMAL(14,2))),0) AS ch_taobaoFlash,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.memberCardConsumption')) AS DECIMAL(14,2))),0) AS ch_memberCardConsumption,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.cash')) AS DECIMAL(14,2))),0) AS ch_cash,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.onsiteDigital')) AS DECIMAL(14,2))),0) AS ch_onsiteDigital,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.memberCardRecharge')) AS DECIMAL(14,2))),0) AS ch_memberCardRecharge
    FROM daily_reports r JOIN stores s ON s.id=r.store_id ${filter}
    GROUP BY r.store_id,s.name ORDER BY ${metric === 'orders' ? 'orders' : metric === 'wasteRate' ? 'waste_rate' : metric === 'members' ? 'members' : 'revenue'} DESC`, params);
  const byDay = await q(`SELECT DATE_FORMAT(r.report_date,'%Y-%m-%d') AS day,
    COALESCE(SUM(COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.totalRevenue')) AS DECIMAL(14,2)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.revenue')) AS DECIMAL(14,2)))),0) AS revenue,
    COALESCE(SUM(${receivedAmountSql}),0) AS received,
    COALESCE(SUM(${discountAmountSql}),0) AS discounts,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.orders')) AS DECIMAL(14,2))),0) AS orders,
    COALESCE(AVG(${trialRateSql}),0) AS trial_rate,
    COALESCE(AVG(${wasteRateSql}),0) AS waste_rate,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.members')) AS DECIMAL(14,2))),0) AS members
    FROM daily_reports r ${filter} GROUP BY r.report_date ORDER BY r.report_date`, params);
  const totals = byStore.reduce((acc, row) => ({
    revenue: acc.revenue + Number(row.revenue || 0), received: acc.received + Number(row.received || 0), discounts: acc.discounts + Number(row.discounts || 0), orders: acc.orders + Number(row.orders || 0),
    members: acc.members + Number(row.members || 0), reportDays: acc.reportDays + Number(row.report_days || 0),
    trialRateSum: acc.trialRateSum + Number(row.trial_rate || 0) * Number(row.report_days || 0),
    wasteRateSum: acc.wasteRateSum + Number(row.waste_rate || 0) * Number(row.report_days || 0),
    meituanGroup: acc.meituanGroup + Number(row.ch_meituanGroup || 0), meituanDelivery: acc.meituanDelivery + Number(row.ch_meituanDelivery || 0),
    douyinGroup: acc.douyinGroup + Number(row.ch_douyinGroup || 0), taobaoFlash: acc.taobaoFlash + Number(row.ch_taobaoFlash || 0),
    memberCardConsumption: acc.memberCardConsumption + Number(row.ch_memberCardConsumption || 0), cash: acc.cash + Number(row.ch_cash || 0),
    onsiteDigital: acc.onsiteDigital + Number(row.ch_onsiteDigital || 0), memberCardRecharge: acc.memberCardRecharge + Number(row.ch_memberCardRecharge || 0)
  }), { revenue: 0, received: 0, discounts: 0, orders: 0, members: 0, reportDays: 0, trialRateSum: 0, wasteRateSum: 0, meituanGroup: 0, meituanDelivery: 0, douyinGroup: 0, taobaoFlash: 0, memberCardConsumption: 0, cash: 0, onsiteDigital: 0, memberCardRecharge: 0 });
  const result = {
    from, to, metric,
    totals: { revenue: totals.revenue, received: totals.received, discounts: totals.discounts, orders: totals.orders, members: totals.members, reportDays: totals.reportDays, trialRate: totals.reportDays ? totals.trialRateSum / totals.reportDays : 0, wasteRate: totals.reportDays ? totals.wasteRateSum / totals.reportDays : 0, avgOrderValue: totals.orders ? totals.revenue / totals.orders : 0, channels: { meituanGroup: totals.meituanGroup, meituanDelivery: totals.meituanDelivery, douyinGroup: totals.douyinGroup, taobaoFlash: totals.taobaoFlash, platformTotal: totals.meituanGroup + totals.meituanDelivery + totals.douyinGroup + totals.taobaoFlash, memberCardConsumption: totals.memberCardConsumption, cash: totals.cash, onsiteDigital: totals.onsiteDigital, memberCardRecharge: totals.memberCardRecharge } },
    byStore: byStore.map(row => ({ storeId: row.store_id, storeName: row.store_name, reportDays: Number(row.report_days || 0), revenue: Number(row.revenue || 0), received: Number(row.received || 0), discounts: Number(row.discounts || 0), orders: Number(row.orders || 0), trialRate: Number(row.trial_rate || 0), wasteRate: Number(row.waste_rate || 0), members: Number(row.members || 0), avgOrderValue: Number(row.orders || 0) ? Number(row.revenue || 0) / Number(row.orders || 0) : 0, metricValues: {} })),
    byDay: byDay.map(row => ({ day: row.day, revenue: Number(row.revenue || 0), received: Number(row.received || 0), discounts: Number(row.discounts || 0), orders: Number(row.orders || 0), trialRate: Number(row.trial_rate || 0), wasteRate: Number(row.waste_rate || 0), members: Number(row.members || 0), avgOrderValue: Number(row.orders || 0) ? Number(row.revenue || 0) / Number(row.orders || 0) : 0 })), details: (await q(`SELECT r.id,r.report_date,r.created_at,r.updated_at,r.submitted_by_name,s.name AS store_name,r.payload FROM daily_reports r JOIN stores s ON s.id=r.store_id WHERE r.report_date BETWEEN ? AND ? ${requestedStore&&requestedStore!=='all'?'AND r.store_id=?':''} ORDER BY r.report_date DESC,r.id DESC`, requestedStore&&requestedStore!=='all'?[from,to,Number(requestedStore)]:[from,to])).map(r=>({...r,payload:json(r.payload)}))
  };
  const detailRows = result.details || [];
  for (const row of result.byStore) { const items=detailRows.filter(d=>Number(d.store_id||0)===Number(row.storeId)||d.store_name===row.storeName); for (const cfg of rankingConfigs) { const vals=items.map(d=>Number((d.payload||{})[cfg.source_key])).filter(Number.isFinite); row.metricValues[cfg.metric_key]=cfg.aggregation==='avg'?(vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:0):vals.reduce((a,b)=>a+b,0); } }
  result.byStore.sort((a,b)=>Number(b.metricValues[metric]??metricValueForLegacy(b,metric))-Number(a.metricValues[metric]??metricValueForLegacy(a,metric)));
  res.json(result);
});
/* V5.3.23 · 多店对比：行是指标、列是门店；收入类取日报汇总，损益类复用 getPLRangeData（与损益表同一口径，毛利率/利润率/净利率分母均为实收），
   订单量/试吃率/报损率与 /api/analytics 同一套聚合 SQL（日均口径）；仅运营/管理员，店长无入口 */
app.get('/api/compare', auth(['ops','admin']), async (req,res)=>{
  const DATE_RE=/^\d{4}-\d{2}-\d{2}$/;
  const today=shanghaiDate();
  const to=DATE_RE.test(String(req.query.to||''))?String(req.query.to):today;
  const from=DATE_RE.test(String(req.query.from||''))?String(req.query.from):(to.slice(0,7)+'-01');
  if(from>to) return res.status(400).json({error:'开始日期不能晚于结束日期'});
  const effTo=to>today?today:to;
  if(from>effTo) return res.status(400).json({error:'开始日期不能晚于今天'});
  const stores=await q("SELECT id,name FROM stores WHERE status='active' ORDER BY id");
  const totalRevenueSql="COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.totalRevenue')) AS DECIMAL(14,4)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.revenue')) AS DECIMAL(14,4)),0)";
  const receivedAmountSql=`COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.received')) AS DECIMAL(14,4)),${totalRevenueSql}-COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0),0)`;
  const discountAmountSql="COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0)";
  const trialAmountSql="COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialAmount')) AS DECIMAL(14,4)),0)";
  const wasteAmountSql="COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteAmount')) AS DECIMAL(14,4)),0)";
  const rateBaseSql=`(${trialAmountSql}+${wasteAmountSql}+${totalRevenueSql})`;
  const trialRateSql=`COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialRatio')) AS DECIMAL(14,4)),CASE WHEN ${rateBaseSql}>0 THEN ${trialAmountSql}/${rateBaseSql}*100 ELSE 0 END)`;
  const wasteRateSql=`COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteRatio')) AS DECIMAL(14,4)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteRate')) AS DECIMAL(14,4)),CASE WHEN ${rateBaseSql}>0 THEN ${wasteAmountSql}/${rateBaseSql}*100 ELSE 0 END)`;
  const agg=await q(`SELECT r.store_id,
    COALESCE(SUM(${totalRevenueSql}),0) AS revenue,
    COALESCE(SUM(${receivedAmountSql}),0) AS received,
    COALESCE(SUM(${discountAmountSql}),0) AS discounts,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.orders')) AS DECIMAL(14,2))),0) AS orders,
    COALESCE(AVG(${trialRateSql}),0) AS trial_rate,
    COALESCE(AVG(${wasteRateSql}),0) AS waste_rate,
    COUNT(*) AS report_days
    FROM daily_reports r WHERE r.report_date BETWEEN ? AND ? GROUP BY r.store_id`,[from,effTo]);
  const aggByStore=new Map(agg.map(r=>[Number(r.store_id),r]));
  const rows=[];
  for(const st of stores){
    const a=aggByStore.get(Number(st.id));
    let pl=null;
    try{ pl=await getPLRangeData(Number(st.id),from,effTo,'ops'); }catch(e){ pl=null; }
    const s=pl&&pl.summary?pl.summary:null;
    const revenue=Number(a?.revenue||0), received=Number(a?.received||0), discounts=Number(a?.discounts||0);
    const orders=Number(a?.orders||0);
    const grossProfit=s?Number(s.grossProfit||0):null;
    const laborTotal=s?Number(s.laborTotal||0):null;
    const operatingProfit=s?Number(s.operatingProfit||0):null;
    const netFinance=s?Number(s.netFinance||0):null;
    const netDividend=s?Number(s.netDividend||0):null;
    const salesExpenses=s?Number(s.salesExpenses||0):null;
    rows.push({
      storeId:Number(st.id), storeName:st.name, reportDays:Number(a?.report_days||0),
      revenue, received, discounts,
      discountRate:revenue>0?round2(discounts/revenue*100):null,
      orders, avgOrderValue:orders>0?round2(revenue/orders):null,
      trialRate:a?round2(Number(a.trial_rate||0)):null,
      wasteRate:a?round2(Number(a.waste_rate||0)):null,
      grossProfit, grossMargin:(grossProfit!==null&&received>0)?round2(grossProfit/received*100):null,
      laborTotal, laborRatio:(laborTotal!==null&&revenue>0)?round2(laborTotal/revenue*100):null,
      salesExpenses, operatingProfit,
      operatingMargin:(operatingProfit!==null&&received>0)?round2(operatingProfit/received*100):null,
      netFinance, netMargin:(netFinance!==null&&received>0)?round2(netFinance/received*100):null,
      netDividend
    });
  }
  res.json({from, to:effTo, stores:rows});
});
// ---- 损益与工时工资（V5.3）----
app.get('/api/monthly-costs', auth(['store','ops','admin']), async (req, res) => {
  const storeId = plStoreScope(req, res, req.query.storeId);
  if (!storeId) return;
  const month = validMonth(req.query.month) || currentMonth();
  const row = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0];
  const costs = {};
  for (const f of PL_COST_FIELDS) costs[f] = Number(row?.[f] || 0);
  res.json({ storeId, month, costsEntered: !!row, costs });
});
/* V5.3.13 · 月费用 upsert（PUT 与费用导入共用同一条写入 SQL） */
async function upsertMonthlyCosts(storeId, month, values, userId) {
  await execSql(`INSERT INTO monthly_costs(store_id,\`month\`,${PL_COST_FIELDS.join(',')},created_by) VALUES(?,?,${PL_COST_FIELDS.map(() => '?').join(',')},?) ON DUPLICATE KEY UPDATE ${PL_COST_FIELDS.map(f => `${f}=VALUES(${f})`).join(',')},created_by=VALUES(created_by)`, [storeId, month, ...PL_COST_FIELDS.map(f => values[f]), userId || null]);
}
app.put('/api/monthly-costs', auth(['ops','admin']), async (req, res) => {
  const storeId = Number(req.body.storeId);
  const month = validMonth(req.body.month);
  if (!Number.isInteger(storeId) || storeId <= 0 || !month) return res.status(400).json({ error: '门店和月份必填，月份格式 YYYY-MM' });
  const store = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0];
  if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  const costs = req.body.costs || {};
  const values = {};
  for (const f of PL_COST_FIELDS) { const v = validMoney(costs[f] ?? 0); if (v === null) return res.status(400).json({ error: '费用金额必须是非负数字' }); values[f] = v; }
  /* V5.3.18 · 锁定校验：12 项固定费用里被锁定的项，提交值与已存值不同时挡回（400）。
     只比“值变了没有”：锁定的项本身没改时，改其他费用仍可正常保存；锁定的项即使绕过前端传参也改不了，必须先解锁。 */
  const lockedRows = await q(`SELECT field FROM pl_forecasts WHERE store_id=? AND \`month\`=? AND field IN (${PL_FIXED_COST_FIELDS.map(f => `'cost_${f}'`).join(',')}) AND locked=1`, [storeId, month]);
  if (lockedRows.length) {
    const stored = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0] || {};
    for (const r of lockedRows) {
      const f = String(r.field).slice(5);
      if (Number(values[f] || 0) !== Number(stored[f] || 0)) return res.status(400).json({ error: `费用项“${PL_COST_LABELS[f]}”已锁定，请先解锁后再修改` });
    }
  }
  await upsertMonthlyCosts(storeId, month, values, req.user.id || null);
  await log(req, 'upsert', 'monthly_costs', `${storeId}:${month}`, { storeId, month });
  changed();
  res.json({ storeId, month, costsEntered: true, costs: values });
});
/* V5.3.13 · 费用导入：表格两列 费用项目/金额，按中文名匹配；preview 只校验不写库；确认写入时未列出的项保持原值，绝不置零 */
app.post('/api/monthly-costs/import', auth(['ops','admin']), async (req, res) => {
  const storeId = Number(req.body.storeId);
  const month = validMonth(req.body.month);
  if (!Number.isInteger(storeId) || storeId <= 0 || !month) return res.status(400).json({ error: '门店和月份必填，月份格式 YYYY-MM' });
  const store = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0];
  if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  const encoded = String(req.body.fileBase64 || '').replace(/^data:.*?;base64,/, '');
  if (!encoded) return res.status(400).json({ error: '没有收到 Excel 文件' });
  let wb;
  try { wb = XLSX.read(Buffer.from(encoded,'base64'), {type:'buffer', cellDates:false}); }
  catch (e) { return res.status(400).json({ error: 'Excel 无法读取，请使用 .xlsx 或 .xls 文件' }); }
  const first = wb.SheetNames[0];
  if (!first) return res.status(400).json({ error: 'Excel 没有工作表' });
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[first], {header:1, defval:'', raw:false});
  const parsed = parseCostImportRows(aoa);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!parsed.items.length && !parsed.unknown.length && !parsed.invalid.length) return res.status(400).json({ error: '未找到费用项目行，请确认表格有“费用项目”和“金额”两列' });
  const row = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0];
  const current = {};
  for (const f of PL_COST_FIELDS) current[f] = Number(row?.[f] || 0);
  const items = parsed.items.map(it => ({ field: it.field, label: it.label, oldValue: current[it.field], newValue: it.value, changed: current[it.field] !== it.value }));
  if (req.body.preview) return res.json({ storeId, month, costsEntered: !!row, items, unknown: parsed.unknown, invalid: parsed.invalid });
  if (parsed.invalid.length) return res.status(400).json({ error: '有 ' + parsed.invalid.length + ' 行金额无效，请修正后重新导入', invalid: parsed.invalid });
  const values = mergeCostImport(current, parsed.items);
  await upsertMonthlyCosts(storeId, month, values, req.user.id || null);
  await log(req, 'upsert', 'monthly_costs', `${storeId}:${month}`, { storeId, month, via: 'import' });
  changed();
  res.json({ storeId, month, costsEntered: true, costs: values, items, unknown: parsed.unknown });
});
app.get('/api/staff', auth(['store','ops','admin']), async (req, res) => {
  const base = "SELECT id,store_id,name,`group`,employment_type,monthly_base,workdays_per_month,position,enabled FROM staff";
  let rows;
  if (req.user.role === 'store') {
    rows = await q(`${base} WHERE store_id=? ORDER BY enabled DESC,\`group\`,name`, [req.user.storeId]);
  } else if (req.query.storeId === 'hq') {
    rows = await q(`${base} WHERE store_id IS NULL ORDER BY enabled DESC,name`);
  } else if (req.query.storeId && req.query.storeId !== 'all') {
    const sid = Number(req.query.storeId);
    if (!Number.isInteger(sid)) return res.status(400).json({ error: '门店参数不合法' });
    rows = await q(`${base} WHERE store_id=? ORDER BY enabled DESC,\`group\`,name`, [sid]);
  } else {
    rows = await q(`${base} ORDER BY enabled DESC,store_id IS NULL,\`group\`,name`);
  }
  // V5.3.17 · 员工工资只对运营/管理员可见：店长只拿记工时需要的字段，不返回月工资基数/应出勤天数/日薪/时薪
  if (req.user.role === 'store') return res.json(rows.map(r => ({ id: r.id, store_id: r.store_id, name: r.name, group: r.group, employment_type: r.employment_type, position: r.position, enabled: r.enabled })));
  res.json(rows.map(r => ({ ...r, dailyWage: r.workdays_per_month ? round2(Number(r.monthly_base || 0) / Number(r.workdays_per_month)) : 0, hourlyWage: r.workdays_per_month ? round2(Number(r.monthly_base || 0) / Number(r.workdays_per_month) / 8) : 0 })));
});
app.post('/api/staff', auth(['ops','admin']), async (req, res) => {
  const name = String(req.body.name || '').trim();
  const group = req.body.group;
  const employmentType = req.body.employmentType || 'full';
  const monthlyBase = validMoney(req.body.monthlyBase);
  const workdays = Number(req.body.workdaysPerMonth);
  const position = String(req.body.position || '').trim().slice(0, 120);
  const storeId = req.body.storeId === null || req.body.storeId === undefined || req.body.storeId === '' ? null : Number(req.body.storeId);
  if (!name) return res.status(400).json({ error: '姓名必填' });
  if (!['front','kitchen','hq'].includes(group)) return res.status(400).json({ error: '分组不合法' });
  if (!['full','part'].includes(employmentType)) return res.status(400).json({ error: '用工类型不合法' });
  if (monthlyBase === null) return res.status(400).json({ error: '月工资基数必须是非负数字' });
  if (!Number.isInteger(workdays) || workdays < 1 || workdays > 31) return res.status(400).json({ error: '应出勤天数须为 1-31' });
  if (storeId !== null && (!Number.isInteger(storeId) || storeId <= 0)) return res.status(400).json({ error: '门店不合法' });
  if (group === 'hq' && storeId !== null) return res.status(400).json({ error: '总部员工不属于任何门店' });
  if (group !== 'hq' && storeId === null) return res.status(400).json({ error: '门店员工必须选择门店' });
  if (storeId !== null) { const st = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0]; if (!st) return res.status(404).json({ error: '门店不存在或已停用' }); }
  try {
    const r = await execSql('INSERT INTO staff(store_id,name,`group`,employment_type,monthly_base,workdays_per_month,position) VALUES(?,?,?,?,?,?,?)', [storeId, name, group, employmentType, monthlyBase, workdays, position]);
    await log(req, 'create', 'staff', r.insertId, { storeId, name, group });
    changed();
    res.json((await q('SELECT * FROM staff WHERE id=?', [r.insertId]))[0]);
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '该门店已有同名员工' }); console.error('[staff-create]', e); return res.status(500).json({ error: '新增员工失败：' + (e.message || '服务器内部错误') }); }
});
app.patch('/api/staff/:id', auth(['ops','admin']), async (req, res) => {
  const row = (await q('SELECT * FROM staff WHERE id=?', [req.params.id]))[0];
  if (!row) return res.status(404).json({ error: '员工不存在' });
  const b = req.body;
  const name = b.name === undefined ? null : String(b.name).trim();
  if (name !== null && !name) return res.status(400).json({ error: '姓名不能为空' });
  const group = b.group === undefined ? null : b.group;
  if (group !== null && !['front','kitchen','hq'].includes(group)) return res.status(400).json({ error: '分组不合法' });
  const employmentType = b.employmentType === undefined ? null : b.employmentType;
  if (employmentType !== null && !['full','part'].includes(employmentType)) return res.status(400).json({ error: '用工类型不合法' });
  const monthlyBase = b.monthlyBase === undefined ? null : validMoney(b.monthlyBase);
  if (b.monthlyBase !== undefined && monthlyBase === null) return res.status(400).json({ error: '月工资基数必须是非负数字' });
  const workdays = b.workdaysPerMonth === undefined ? null : Number(b.workdaysPerMonth);
  if (workdays !== null && (!Number.isInteger(workdays) || workdays < 1 || workdays > 31)) return res.status(400).json({ error: '应出勤天数须为 1-31' });
  const enabled = b.enabled === undefined ? null : (b.enabled ? 1 : 0);
  const position = b.position === undefined ? null : String(b.position).trim().slice(0, 120);
  const finalGroup = group ?? row.group;
  if (row.store_id === null && finalGroup !== 'hq') return res.status(400).json({ error: '总部员工分组只能是总部' });
  if (row.store_id !== null && finalGroup === 'hq') return res.status(400).json({ error: '门店员工分组不能改为总部' });
  try {
    await execSql('UPDATE staff SET name=COALESCE(?,name),`group`=COALESCE(?,`group`),employment_type=COALESCE(?,employment_type),monthly_base=COALESCE(?,monthly_base),workdays_per_month=COALESCE(?,workdays_per_month),position=COALESCE(?,position),enabled=COALESCE(?,enabled) WHERE id=?', [name, group, employmentType, monthlyBase, workdays, position, enabled, req.params.id]);
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '该门店已有同名员工' }); console.error('[staff-update]', e); return res.status(500).json({ error: '保存员工失败：' + (e.message || '服务器内部错误') }); }
  await log(req, 'update', 'staff', req.params.id, b);
  changed();
  res.json((await q('SELECT * FROM staff WHERE id=?', [req.params.id]))[0]);
});
app.delete('/api/staff/:id', auth(['admin']), verifyActionPassword, async (req, res) => {
  if (req.body.confirm !== 'DELETE') return res.status(400).json({ error: '需要二次确认' });
  const row = (await q('SELECT * FROM staff WHERE id=?', [req.params.id]))[0];
  if (!row) return res.status(404).json({ error: '员工不存在' });
  const used = await q('SELECT COUNT(*) AS count FROM work_hours WHERE staff_id=?', [row.id]);
  /* V5.3.20 · 删员工死循环修好：以前只要有工时记录就一律拦删，提示却说“请先停用”，但停用并不删工时记录，所以停用后还是删不掉。现在改成：有工时且仍在启用状态才拦（提示先停用，停用后可删）；已停用的允许删，工时记录随员工一并删（work_hours 外键 ON DELETE CASCADE），历史人力成本会相应变化，删前弹窗会提醒。 */
  if (Number(used[0].count) && Number(row.enabled)) return res.status(409).json({ error: '该员工已有工时记录，请先停用，停用后可删除' });
  await execSql('DELETE FROM staff WHERE id=?', [row.id]);
  await log(req, 'delete', 'staff', row.id, { name: row.name });
  changed();
  res.json({ ok: true });
});
app.get('/api/work-hours', auth(['store','ops','admin']), async (req, res) => {
  const date = String(req.query.date || '');
  const month = validMonth(req.query.month);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) && !month) return res.status(400).json({ error: '请指定日期或月份' });
  let staffScope = '1=1';
  const params = [];
  if (req.user.role === 'store') { staffScope = 's.store_id=?'; params.push(req.user.storeId); }
  else if (req.query.storeId === 'hq') { staffScope = 's.store_id IS NULL'; }
  else if (req.query.storeId && req.query.storeId !== 'all') {
    const sid = Number(req.query.storeId);
    if (!Number.isInteger(sid)) return res.status(400).json({ error: '门店参数不合法' });
    staffScope = 's.store_id=?'; params.push(sid);
  }
  let dateScope = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { dateScope = ' AND w.work_date=?'; params.push(date); }
  else { const { from, to } = monthBounds(month); dateScope = ' AND w.work_date BETWEEN ? AND ?'; params.push(from, to); }
  const rows = await q(`SELECT w.id,w.staff_id,DATE_FORMAT(w.work_date,'%Y-%m-%d') AS work_date,w.hours,s.name,s.\`group\`,s.employment_type,s.store_id FROM work_hours w JOIN staff s ON s.id=w.staff_id WHERE ${staffScope}${dateScope} ORDER BY s.\`group\`,s.name,w.work_date`, params);
  res.json(rows.map(r => ({ id: r.id, staffId: r.staff_id, date: String(r.work_date).slice(0, 10), hours: Number(r.hours || 0), name: r.name, group: r.group, employmentType: r.employment_type, storeId: r.store_id })));
});
app.put('/api/work-hours', auth(['store','ops','admin']), async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: '没有需要保存的工时' });
  const normalized = [];
  const seen = new Set();
  for (const [i, it] of items.entries()) {
    const staffId = Number(it.staffId);
    const date = String(it.date || '');
    const hours = Number(it.hours);
    if (!Number.isInteger(staffId) || staffId <= 0) return res.status(400).json({ error: `第 ${i + 1} 行员工不合法` });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: `第 ${i + 1} 行日期不合法` });
    if (!Number.isFinite(hours) || hours < 0 || hours > 24) return res.status(400).json({ error: `第 ${i + 1} 行工时须为 0-24 小时` });
    const key = `${staffId}:${date}`;
    if (seen.has(key)) return res.status(400).json({ error: `第 ${i + 1} 行工时重复` });
    seen.add(key);
    normalized.push({ staffId, date, hours });
  }
  const staffRows = await q(`SELECT id,store_id FROM staff WHERE id IN (${[...new Set(normalized.map(x => x.staffId))].map(() => '?').join(',')})`, [...new Set(normalized.map(x => x.staffId))]);
  if (staffRows.length !== new Set(normalized.map(x => x.staffId)).size) return res.status(404).json({ error: '存在不存在的员工' });
  if (req.user.role === 'store' && staffRows.some(r => Number(r.store_id) !== Number(req.user.storeId))) return res.status(403).json({ error: '只能录入本门店员工的工时' });
  let saved = 0, deleted = 0;
  await inTransaction(async ({ exec }) => {
    for (const it of normalized) {
      if (it.hours === 0) { const r = await exec('DELETE FROM work_hours WHERE staff_id=? AND work_date=?', [it.staffId, it.date]); deleted += r.affectedRows || 0; }
      else { await exec('INSERT INTO work_hours(staff_id,work_date,hours) VALUES(?,?,?) ON DUPLICATE KEY UPDATE hours=VALUES(hours)', [it.staffId, it.date, it.hours]); saved++; }
    }
  });
  await log(req, 'upsert', 'work_hours', 'batch', { count: normalized.length, saved, deleted });
  changed();
  res.json({ ok: true, saved, deleted });
});
app.get('/api/daily-wages', auth(['ops','admin']), async (req, res) => { // V5.3.17 · 日工资含每人员工工资合计，只对运营/管理员开放
  const month = validMonth(req.query.month) || currentMonth();
  if (req.query.storeId === 'hq') {
    const labor = await computeLaborMonth(null, month);
    return res.json({ storeId: 'hq', month, ...labor });
  }
  const storeId = plStoreScope(req, res, req.query.storeId);
  if (!storeId) return;
  const labor = await computeLaborMonth(storeId, month);
  res.json({ storeId, month, ...labor });
});
/* V5.3.13 · 损益取数（/api/pl 与损益导出共用；返回值与原 /api/pl 一致，另加 storeName） */
async function getPLData(storeId, month) {
  const { from, to } = monthBounds(month);
  const totalRevenueSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.totalRevenue')) AS DECIMAL(14,4)),CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.revenue')) AS DECIMAL(14,4)),0)";
  const receivedAmountSql = `COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.received')) AS DECIMAL(14,4)),${totalRevenueSql}-COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0),0)`;
  const discountAmountSql = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.discounts')) AS DECIMAL(14,4)),0)";
  const row = (await q(`SELECT
    COALESCE(SUM(${totalRevenueSql}),0) AS revenue,
    COALESCE(SUM(${receivedAmountSql}),0) AS received,
    COALESCE(SUM(${discountAmountSql}),0) AS discounts,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialAmount')) AS DECIMAL(14,4))),0) AS waste_trial,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.productionWaste')) AS DECIMAL(14,4))),0) AS waste_production,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteAmount')) AS DECIMAL(14,4))),0) AS waste_evening,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.eggTartGiftAmount')) AS DECIMAL(14,4))),0) AS waste_checkin,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.trialSaleWaste')) AS DECIMAL(14,4))),0) AS waste_trial_sale,
    COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(r.payload,'$.wasteAmount')) AS DECIMAL(14,4))),0) AS waste_fallback,
    COUNT(*) AS report_days
    FROM daily_reports r WHERE r.store_id=? AND r.report_date BETWEEN ? AND ?`, [storeId, from, to]))[0];
  const costsRow = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0];
  const costs = {};
  for (const f of PL_COST_FIELDS) costs[f] = Number(costsRow?.[f] || 0);
  const labor = await computeLaborMonth(storeId, month);
  const storeRow = (await q('SELECT name FROM stores WHERE id=?', [storeId]))[0];
  const pl = buildPL({
    revenue: row.revenue, discounts: row.discounts, received: row.received, vat: costs.vat,
    wasteByCat: { trial: row.waste_trial, production: row.waste_production, evening: row.waste_evening, checkin: row.waste_checkin, trialSale: row.waste_trial_sale },
    wasteAmountFallback: row.waste_fallback,
    materialCost: costs.material_cost, packagingCost: costs.packaging_cost,
    laborFront: labor.groupTotals.front, laborKitchen: labor.groupTotals.kitchen, laborHq: labor.hqApportioned,
    costs
  });
  return { storeId, month, storeName: storeRow?.name || '', reportDays: Number(row.report_days || 0), costsEntered: !!costsRow, laborFrom: { staffCount: labor.staffCount, dayCount: labor.dayCount, storeCount: labor.storeCount, hqApportioned: labor.hqApportioned }, ...pl };
}
/* V5.3.18 · 上月 YYYY-MM */
function prevMonth(month) {
  const [y, m] = String(month).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}
function forecastRowJson(r) {
  if (!r) return null;
  return { field: r.field, kind: r.kind, value: Number(r.value), locked: Number(r.locked) === 1, source: r.source, updated_by: r.updated_by || '', updated_at: r.updated_at || null };
}
function isForecastField(field) { return Object.prototype.hasOwnProperty.call(PL_FORECAST_DEFAULTS, field); }
function validForecastValue(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; }
/* V5.3.18 · 预判取数与自动填充：读该店该月 pl_forecasts；缺失字段按 PL_FORECAST_DEFAULTS 自动补齐写入（source='auto'，只填空白项，绝不覆盖已有行；12 个 cost_* 默认取上月 monthly_costs 同项值，没有则 0） */
async function getForecasts(storeId, month) {
  const rows = await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=?', [storeId, month]);
  const byField = new Map(rows.map(r => [r.field, r]));
  const missing = Object.keys(PL_FORECAST_DEFAULTS).filter(f => !byField.has(f));
  if (missing.length) {
    let prevCosts = null;
    if (missing.some(f => f.startsWith('cost_'))) {
      const prow = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, prevMonth(month)]))[0];
      prevCosts = {};
      for (const f of PL_COST_FIELDS) prevCosts[f] = Number(prow?.[f] || 0);
    }
    for (const field of missing) {
      const def = PL_FORECAST_DEFAULTS[field];
      let value = def.value;
      if (field.startsWith('cost_')) value = prevCosts ? Number(prevCosts[field.slice(5)] || 0) : 0;
      await execSql("INSERT INTO pl_forecasts(store_id,`month`,field,kind,value,locked,source,updated_by) VALUES(?,?,?,?,?,0,'auto','') ON DUPLICATE KEY UPDATE id=id", [storeId, month, field, def.kind, value]);
    }
    const fresh = await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=?', [storeId, month]);
    return Object.keys(PL_FORECAST_DEFAULTS).map(f => forecastRowJson(fresh.find(r => r.field === f))).filter(Boolean);
  }
  return Object.keys(PL_FORECAST_DEFAULTS).map(f => forecastRowJson(byField.get(f))).filter(Boolean);
}
/* V5.3.18 · 给定日期所在周的周一（按本地日历日期算，与前端 weekRangeOf 一致） */
function mondayOfWeek(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(iso, -((dow + 6) % 7));
}
/* V5.3.18 · 区间损益（供 /api/pl-range 与区间导出共用）：先算每一天（buildDailyPL），再按时间段加总。
   口径：人力按工时逐人逐日实际算（calcDailyWage，总部按活跃门店数平摊；工资标准缺失按 0 计并计数）；
   固定费用取当日所属月 monthly_costs（无则上月同项，无则 0）；变动率取当日所属月 forecasts。
   hours/staffCount 只计本店前厅/后厨员工（与 computeLaborMonth 的 staffCount/dayCount 口径一致，总部只贡献平摊后的人力金额，不计工时）；
   missingWageCount 计入本店与总部员工（两者的工资都进本店人力成本）；unrecordedDays 指本店或总部无人录工时的日期。
   每日总部平摊不逐日 round2（否则 31 天累加与月度 round2(合计/店数) 差出分位），汇总时再 round2。 */
async function getPLRangeData(storeId, from, to, role = 'ops') {
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (!DATE_RE.test(String(from || '')) || !DATE_RE.test(String(to || ''))) throw new Error('日期格式应为 YYYY-MM-DD');
  if (from > to) throw new Error('开始日期不能晚于结束日期');
  const today = shanghaiDate();
  if (to > today) to = today;
  if (from > to) throw new Error('开始日期不能晚于今天');
  const utcDay = iso => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  const daySpan = Math.round((utcDay(to) - utcDay(from)) / 86400000) + 1;
  if (daySpan > 366) throw new Error('时间段不能超过 366 天');
  const dates = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const storeRow = (await q('SELECT name FROM stores WHERE id=?', [storeId]))[0];
  const reportRows = await q("SELECT DATE_FORMAT(report_date,'%Y-%m-%d') AS report_date,payload FROM daily_reports WHERE store_id=? AND report_date BETWEEN ? AND ?", [storeId, from, to]);
  const reportByDate = new Map(reportRows.map(r => [String(r.report_date).slice(0, 10), parseDailyReportPayload(json(r.payload))]));
  const months = [...new Set(dates.map(d => d.slice(0, 7)))];
  const costsByMonth = new Map();
  for (const month of months) {
    const row = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0];
    costsByMonth.set(month, row || null);
    const pm = prevMonth(month);
    if (!costsByMonth.has(pm)) {
      const prow = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, pm]))[0];
      costsByMonth.set(pm, prow || null);
    }
  }
  const forecastsByMonth = new Map();
  for (const month of months) forecastsByMonth.set(month, await getForecasts(storeId, month));
  const staffRows = await q("SELECT id,store_id,name,`group`,employment_type,monthly_base,workdays_per_month,position,enabled FROM staff WHERE enabled=1");
  const staffById = new Map(staffRows.map(s => [Number(s.id), s]));
  const hoursRows = await q("SELECT staff_id,DATE_FORMAT(work_date,'%Y-%m-%d') AS work_date,hours FROM work_hours WHERE work_date BETWEEN ? AND ?", [from, to]);
  const hoursByDate = new Map();
  for (const h of hoursRows) {
    const date = String(h.work_date).slice(0, 10);
    const list = hoursByDate.get(date) || [];
    list.push({ staff: staffById.get(Number(h.staff_id)), hours: Number(h.hours || 0) });
    hoursByDate.set(date, list);
  }
  const storeCount = Number((await q("SELECT COUNT(*) AS count FROM stores WHERE status='active'"))[0]?.count || 0);
  const days = [];
  const missingWageStaff = new Map();
  const staffWithHours = new Set();
  for (const date of dates) {
    const month = date.slice(0, 7);
    const report = reportByDate.get(date);
    const hasReport = !!report;
    const parsed = report || { revenue: 0, discounts: 0, received: 0, wasteByCat: { trial: 0, production: 0, evening: 0, checkin: 0, trialSale: 0 }, wasteTotal: 0, wasteAmountFallback: 0 };
    const dayHours = hoursByDate.get(date) || [];
    let laborFront = 0, laborKitchen = 0, laborHqDay = 0, hours = 0;
    const staffToday = new Set();
    let missingWageCount = 0;
    let hoursRecorded = false;
    for (const { staff, hours: hrs } of dayHours) {
      if (!staff) continue;
      const isHq = staff.store_id === null || staff.group === 'hq';
      if (!isHq && Number(staff.store_id) !== Number(storeId)) continue;
      hoursRecorded = true;
      const wage = calcDailyWage(staff, hrs);
      if (wage === null) { missingWageCount++; missingWageStaff.set(Number(staff.id), staff.name); }
      const w = wage || 0;
      if (isHq) { laborHqDay += w; continue; }
      hours += hrs;
      staffToday.add(Number(staff.id));
      staffWithHours.add(Number(staff.id));
      if (staff.group === 'kitchen') laborKitchen += w; else laborFront += w;
    }
    const laborHq = storeCount > 0 ? laborHqDay / storeCount : 0;
    const cur = costsByMonth.get(month);
    const prev = costsByMonth.get(prevMonth(month));
    const fixedSource = cur ? 'current' : (prev ? 'prev' : 'none');
    const fixedCosts = {};
    for (const f of PL_FIXED_COST_FIELDS) fixedCosts[f] = Number((fixedSource === 'current' ? cur : fixedSource === 'prev' ? prev : null)?.[f] || 0);
    const forecastRows = forecastsByMonth.get(month) || [];
    const fval = field => Number((forecastRows.find(r => r.field === field) || {}).value || 0);
    const rates = { materialDailyPct: fval('material_daily_pct'), wasteMaterialPct: fval('waste_material_pct'), packagingDailyPct: fval('packaging_daily_pct'), paymentDailyPct: fval('payment_daily_pct'), r48Pct: fval('r48_pct'), vatRate: fval('vat_rate') };
    const daysInMonth = Number(monthBounds(month).to.slice(8, 10));
    const marks = [];
    if (!hasReport) marks.push('日报未提交');
    if (fixedSource === 'prev') marks.push('固定费用按上月预估');
    if (fixedSource === 'none') marks.push('固定费用未设定');
    if (!hoursRecorded) marks.push('工时未录');
    if (missingWageCount > 0) marks.push('工资标准缺失');
    days.push(buildDailyPL({
      date, hasReport,
      revenue: parsed.revenue, discounts: parsed.discounts, received: parsed.received,
      wasteByCat: parsed.wasteByCat, wasteAmountFallback: parsed.wasteAmountFallback,
      laborFront, laborKitchen, laborHq,
      hours, staffCount: staffToday.size, missingWageCount, hoursRecorded,
      fixedCosts, fixedSource, daysInMonth, rates, marks
    }));
  }
  const sum2 = key => round2(days.reduce((a, d) => a + Number(d[key] || 0), 0));
  const sumWasteCat = k => round2(days.reduce((a, d) => a + Number(d.wasteByCat?.[k] || 0), 0));
  const summaryRevenue = sum2('revenue');
  const summaryWasteTotal = sum2('wasteTotal');
  const summaryWasteByCat = { trial: sumWasteCat('trial'), production: sumWasteCat('production'), evening: sumWasteCat('evening'), checkin: sumWasteCat('checkin'), trialSale: sumWasteCat('trialSale') };
  const summaryWasteMaterialTotal = sum2('wasteMaterialTotal');
  const wasteExTrialTotal = summaryWasteTotal - summaryWasteByCat.trialSale;
  const summaryWasteMaterialByCat = {};
  for (const k of ['trial', 'production', 'evening', 'checkin']) summaryWasteMaterialByCat[k] = wasteExTrialTotal > 0 ? round2(summaryWasteMaterialTotal * summaryWasteByCat[k] / wasteExTrialTotal) : 0;
  summaryWasteMaterialByCat.trialSale = 0;
  const summaryFixed = {};
  for (const f of PL_FIXED_COST_FIELDS) summaryFixed[f] = round2(days.reduce((a, d) => a + Number(d.fixedCosts?.[f] || 0), 0));
  const summaryCosts = {};
  for (const f of PL_COST_FIELDS) summaryCosts[f] = round2(months.reduce((a, m) => a + Number(costsByMonth.get(m)?.[f] || 0), 0));
  const summaryOperatingProfit = sum2('operatingProfit');
  const summaryLaborTotal = sum2('laborTotal');
  const totalProfit = round2(summaryOperatingProfit + summaryCosts.non_operating_income - summaryCosts.non_operating_expense);
  const netFinance = round2(totalProfit - summaryCosts.income_tax);
  const netDividend = round2(netFinance + summaryCosts.depreciation);
  const reportDays = days.filter(d => d.hasReport).length;
  const summary = {
    revenue: summaryRevenue, discounts: sum2('discounts'), received: sum2('received'), vat: sum2('vat'),
    afterTaxReceived: sum2('afterTaxReceived'), preWasteIncome: round2(summaryRevenue + summaryWasteTotal),
    wasteByCat: summaryWasteByCat, wasteTotal: summaryWasteTotal,
    wasteMaterialByCat: summaryWasteMaterialByCat,
    totalCost: round2(sum2('materialCost') + sum2('packagingCost')),
    packagingCost: sum2('packagingCost'), materialCost: sum2('materialCost'),
    normalMaterialCost: sum2('normalMaterialCost'), wasteMaterialTotal: summaryWasteMaterialTotal,
    grossProfit: sum2('grossProfit'), salesExpenses: sum2('salesExpenses'),
    paymentFee: sum2('paymentFee'), r48: sum2('r48'),
    laborTotal: summaryLaborTotal, laborFront: sum2('laborFront'), laborKitchen: sum2('laborKitchen'), laborHq: sum2('laborHq'),
    fixedCosts: summaryFixed, costs: summaryCosts,
    operatingProfit: summaryOperatingProfit,
    totalProfit, netFinance, netDividend,
    reportDays, totalDays: days.length,
    missingReportDates: days.filter(d => !d.hasReport).map(d => d.date),
    avgDaily: {
      revenue: reportDays ? round2(summaryRevenue / reportDays) : 0,
      received: reportDays ? round2(sum2('received') / reportDays) : 0,
      operatingProfit: reportDays ? round2(summaryOperatingProfit / reportDays) : 0
    }
  };
  let monthlyActual = null;
  const mFrom = from.slice(0, 7);
  if (from === mFrom + '-01' && to === monthBounds(mFrom).to && costsByMonth.get(mFrom)) monthlyActual = await getPLData(storeId, mFrom);
  const totalHours = round2(days.reduce((a, d) => a + Number(d.hours || 0), 0));
  const labor = {
    totalHours,
    staffCount: staffWithHours.size,
    front: sum2('laborFront'), kitchen: sum2('laborKitchen'), hq: sum2('laborHq'), laborTotal: summaryLaborTotal,
    laborRatio: summaryRevenue > 0 ? round2(summaryLaborTotal / summaryRevenue * 100) : null,
    outputPerHour: totalHours > 0 ? round2(summaryRevenue / totalHours) : null,
    outputPerPerson: staffWithHours.size > 0 ? round2(summaryRevenue / staffWithHours.size) : null,
    profitPerHour: totalHours > 0 ? round2(summaryOperatingProfit / totalHours) : null,
    laborCostPerHour: totalHours > 0 ? round2(summaryLaborTotal / totalHours) : null,
    missingWageCount: missingWageStaff.size,
    missingWageNames: (role === 'ops' || role === 'admin') ? [...missingWageStaff.values()] : [],
    unrecordedDays: dates.filter(d => !(hoursByDate.get(d) || []).some(x => x.staff && (x.staff.store_id === null || x.staff.group === 'hq' || Number(x.staff.store_id) === Number(storeId))))
  };
  const orderRows = await q("SELECT order_date,total_amount,status FROM daily_orders WHERE store_id=? AND order_date BETWEEN ? AND ?", [storeId, from, to]);
  const submittedAmount = round2(orderRows.filter(o => o.status === 'submitted').reduce((a, o) => a + Number(o.total_amount || 0), 0));
  const draftAmount = round2(orderRows.filter(o => o.status === 'draft').reduce((a, o) => a + Number(o.total_amount || 0), 0));
  const weekFrom = mondayOfWeek(to);
  const weekTo = addDays(weekFrom, 6);
  const weekReportRows = await q("SELECT DATE_FORMAT(report_date,'%Y-%m-%d') AS report_date,payload FROM daily_reports WHERE store_id=? AND report_date BETWEEN ? AND ?", [storeId, weekFrom, weekTo]);
  let weekRevenue = 0, weekWaste = 0;
  for (const r of weekReportRows) { const p = parseDailyReportPayload(json(r.payload)); weekRevenue += p.revenue; weekWaste += p.wasteTotal; }
  weekRevenue = round2(weekRevenue);
  weekWaste = round2(weekWaste);
  const weekOrderRows = await q("SELECT total_amount,status FROM daily_orders WHERE store_id=? AND order_date BETWEEN ? AND ?", [storeId, weekFrom, weekTo]);
  const weekSubmitted = round2(weekOrderRows.filter(o => o.status === 'submitted').reduce((a, o) => a + Number(o.total_amount || 0), 0));
  const weekDiff = round2(weekSubmitted - weekRevenue);
  const weekWasteRate = (weekRevenue + weekWaste) > 0 ? round2(weekWaste / (weekRevenue + weekWaste) * 100) : null;
  const ordering = {
    submittedAmount, draftAmount,
    ratio: summaryRevenue > 0 ? round2(submittedAmount / summaryRevenue * 100) : null,
    weekFrom, weekTo, weekSubmitted, weekRevenue,
    weekDiff,
    weekDiffRate: weekRevenue > 0 ? round2(weekDiff / weekRevenue * 100) : null,
    weekWasteRate,
    overOrderAlert: weekRevenue > 0 && weekSubmitted > weekRevenue * 1.05 && weekWasteRate !== null && weekWasteRate > 5
  };
  const forecasts = [];
  for (const month of months) for (const r of (forecastsByMonth.get(month) || [])) forecasts.push({ month, ...r });
  return { storeId, storeName: storeRow?.name || '', from, to, today, days, summary, monthlyActual, labor, ordering, forecasts };
}
app.get('/api/pl', auth(['store','ops','admin']), async (req, res) => {
  const storeId = plStoreScope(req, res, req.query.storeId);
  if (!storeId) return;
  const month = validMonth(req.query.month) || currentMonth();
  res.json(await getPLData(storeId, month));
});
/* V5.3.18 · 区间损益：日行 + 区间汇总 + 人效 + 报货串联；店长强制本店（plStoreScope），只返回人力合计与缺失人数，不含任何个人工资 */
app.get('/api/pl-range', auth(['store','ops','admin']), async (req, res) => {
  const storeId = plStoreScope(req, res, req.query.storeId);
  if (!storeId) return;
  try { res.json(await getPLRangeData(storeId, req.query.from, req.query.to, req.user.role)); }
  catch (e) { res.status(400).json({ error: e.message || '时间段不合法' }); }
});
/* V5.3.18 · 预判表读取：店长也能调（只看率，不含工资）；缺失项由 getForecasts 自动补齐 */
app.get('/api/pl-forecasts', auth(['store','ops','admin']), async (req, res) => {
  const storeId = plStoreScope(req, res, req.query.storeId);
  if (!storeId) return;
  const month = validMonth(req.query.month) || currentMonth();
  res.json({ storeId, month, rows: await getForecasts(storeId, month) });
});
/* V5.3.18 · 预判表修改：仅运营/管理员；锁定的项返回 403，须先解锁 */
app.put('/api/pl-forecasts', auth(['ops','admin']), async (req, res) => {
  const storeId = Number(req.body.storeId);
  const month = validMonth(req.body.month);
  const field = String(req.body.field || '');
  const value = validForecastValue(req.body.value);
  if (!Number.isInteger(storeId) || storeId <= 0 || !month) return res.status(400).json({ error: '门店和月份必填，月份格式 YYYY-MM' });
  if (!isForecastField(field)) return res.status(400).json({ error: '预判项不合法' });
  if (value === null) return res.status(400).json({ error: '预判值必须是非负数字' });
  const store = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0];
  if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  const existing = (await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]))[0];
  if (existing && Number(existing.locked) === 1) return res.status(403).json({ error: '该项已锁定，请先解锁后再修改' });
  const def = PL_FORECAST_DEFAULTS[field];
  await execSql("INSERT INTO pl_forecasts(store_id,`month`,field,kind,value,locked,source,updated_by) VALUES(?,?,?,?,?,0,'manual',?) ON DUPLICATE KEY UPDATE value=VALUES(value),source='manual',updated_by=VALUES(updated_by)", [storeId, month, field, def.kind, value, req.user.name || '']);
  await log(req, 'update', 'pl_forecasts', `${storeId}:${month}:${field}`, { value });
  changed();
  res.json(forecastRowJson((await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]))[0]));
});
/* V5.3.18 · 预判锁定：仅运营/管理员；不存在则先按默认值创建再锁 */
app.post('/api/pl-forecasts/lock', auth(['ops','admin']), async (req, res) => {
  const storeId = Number(req.body.storeId);
  const month = validMonth(req.body.month);
  const field = String(req.body.field || '');
  if (!Number.isInteger(storeId) || storeId <= 0 || !month) return res.status(400).json({ error: '门店和月份必填，月份格式 YYYY-MM' });
  if (!isForecastField(field)) return res.status(400).json({ error: '预判项不合法' });
  const store = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0];
  if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  const def = PL_FORECAST_DEFAULTS[field];
  await execSql("INSERT INTO pl_forecasts(store_id,`month`,field,kind,value,locked,source,updated_by) VALUES(?,?,?,?,?,0,'auto','') ON DUPLICATE KEY UPDATE id=id", [storeId, month, field, def.kind, def.value]);
  await execSql('UPDATE pl_forecasts SET locked=1 WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]);
  await log(req, 'update', 'pl_forecasts', `${storeId}:${month}:${field}`, { locked: true });
  changed();
  res.json(forecastRowJson((await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]))[0]));
});
/* V5.3.18 · 预判解锁：仅运营/管理员，且须通过管理员操作密码校验（verifyActionPassword） */
app.post('/api/pl-forecasts/unlock', auth(['ops','admin']), verifyActionPassword, async (req, res) => {
  const storeId = Number(req.body.storeId);
  const month = validMonth(req.body.month);
  const field = String(req.body.field || '');
  if (!Number.isInteger(storeId) || storeId <= 0 || !month) return res.status(400).json({ error: '门店和月份必填，月份格式 YYYY-MM' });
  if (!isForecastField(field)) return res.status(400).json({ error: '预判项不合法' });
  const store = (await q("SELECT id FROM stores WHERE id=? AND status='active'", [storeId]))[0];
  if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  await execSql('UPDATE pl_forecasts SET locked=0 WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]);
  await log(req, 'update', 'pl_forecasts', `${storeId}:${month}:${field}`, { locked: false });
  changed();
  res.json(forecastRowJson((await q('SELECT * FROM pl_forecasts WHERE store_id=? AND `month`=? AND field=?', [storeId, month, field]))[0]));
});
function metricValueForLegacy(row,metric){return metric==='orders'?Number(row.orders||0):metric==='wasteRate'?Number(row.wasteRate||0):metric==='members'?Number(row.members||0):Number(row.revenue||0)}
function exceptionScope(req,res){const params=[];let where='1=1';if(req.user.role==='store'){where+=' AND e.store_id=?';params.push(req.user.storeId)}else if(req.query.storeId&&req.query.storeId!=='all'){where+=' AND e.store_id=?';params.push(Number(req.query.storeId))}if(/^\d{4}-\d{2}-\d{2}$/.test(req.query.from||'')){where+=' AND e.exception_date>=?';params.push(req.query.from)}if(/^\d{4}-\d{2}-\d{2}$/.test(req.query.to||'')){where+=' AND e.exception_date<=?';params.push(req.query.to)}return {where,params}}
async function refreshOperationalExceptions(req){const from=/^\d{4}-\d{2}-\d{2}$/.test(req.query.from||'')?req.query.from:addDays(shanghaiDate(),-30);const to=/^\d{4}-\d{2}-\d{2}$/.test(req.query.to||'')?req.query.to:shanghaiDate();const sid=req.user.role==='store'?Number(req.user.storeId):(req.query.storeId&&req.query.storeId!=='all'?Number(req.query.storeId):null);const params=[from,to];let scope='';if(sid){scope=' AND r.store_id=?';params.push(sid)}const rows=await q(`SELECT r.id,r.store_id,r.report_date,s.name AS store_name,r.payload FROM daily_reports r JOIN stores s ON s.id=r.store_id WHERE r.report_date BETWEEN ? AND ?${scope}`,params);const found=[];for(const r of rows){const p=json(r.payload),revenue=Number(p.totalRevenue??p.revenue??0),trial=Number(p.trialAmount||0),waste=Number(p.wasteAmount||0),base=trial+waste+revenue,trialRate=Number(p.trialRatio??(base?trial/base*100:0)),wasteRate=Number(p.wasteRatio??p.wasteRate??(base?waste/base*100:0));if(wasteRate>=5)found.push({key:`waste-rate:${r.store_id}:${r.report_date}`,storeId:r.store_id,storeName:r.store_name,date:r.report_date,type:'waste_rate',level:wasteRate>=8?'critical':'high',title:'报损率偏高',value:wasteRate,unit:'%',threshold:5,detail:`报损金额 ${waste.toFixed(2)} 元 ÷ 口径基数 ${base.toFixed(2)} 元` ,reportId:r.id});if(trialRate>=4)found.push({key:`trial-rate:${r.store_id}:${r.report_date}`,storeId:r.store_id,storeName:r.store_name,date:r.report_date,type:'trial_rate',level:trialRate>=6?'high':'medium',title:'试吃率需要关注',value:trialRate,unit:'%',threshold:4,detail:`试吃金额 ${trial.toFixed(2)} 元 ÷ 口径基数 ${base.toFixed(2)} 元`,reportId:r.id})}const tasks=await q(`SELECT t.id,t.store_id,t.task_date,t.target_value,t.actual_value,s.name AS store_name FROM tasks t JOIN stores s ON s.id=t.store_id WHERE t.task_date BETWEEN ? AND ? AND t.target_value>0 AND t.actual_value=0${sid?' AND t.store_id=?':''}`,sid?[from,to,sid]:[from,to]);for(const t of tasks)found.push({key:`missing-report:${t.store_id}:${t.task_date}`,storeId:t.store_id,storeName:t.store_name,date:t.task_date,type:'missing_report',level:'high',title:'日报未回填',value:0,unit:'元',threshold:Number(t.target_value),detail:`实收为 0，目标 ${Number(t.target_value).toFixed(2)} 元`,reportId:null});const issues=await q(`SELECT i.id,i.store_id,DATE(i.created_at) AS issue_date,s.name AS store_name,i.type,i.content FROM issues i JOIN stores s ON s.id=i.store_id WHERE i.status='pending' AND DATE(i.created_at) BETWEEN ? AND ?${sid?' AND i.store_id=?':''}`,sid?[from,to,sid]:[from,to]);for(const i of issues)found.push({key:`issue:${i.id}`,storeId:i.store_id,storeName:i.store_name,date:i.issue_date,type:'pending_issue',level:'medium',title:'反馈待处理',value:0,unit:'条',threshold:0,detail:`${i.type}：${String(i.content||'').slice(0,80)}`,reportId:null});for(const x of found)await execSql('INSERT INTO operational_exceptions(exception_key,store_id,exception_date,exception_type) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE updated_at=CURRENT_TIMESTAMP',[x.key,x.storeId,x.date,x.type]);return found}
app.get('/api/exceptions', auth(['store','ops','admin']), async (req,res)=>{await refreshOperationalExceptions(req);const {where,params}=exceptionScope(req,res);const rows=await q(`SELECT e.*,s.name AS store_name,u.name AS handled_by_name FROM operational_exceptions e JOIN stores s ON s.id=e.store_id LEFT JOIN users u ON u.id=e.handled_by WHERE ${where} ORDER BY FIELD(e.status,'open','processing','resolved','ignored'),e.exception_date DESC,e.id DESC LIMIT 500`,params);const latest=await refreshOperationalExceptions(req);const details=new Map(latest.map(x=>[x.key,x]));res.json(rows.map(x=>({...x,...(details.get(x.exception_key)||{}),status:x.status,handledByName:x.handled_by_name||''})))});
app.patch('/api/exceptions/:id', auth(['store','ops','admin']), async (req,res)=>{const row=(await q('SELECT * FROM operational_exceptions WHERE id=?',[req.params.id]))[0];if(!row)return res.status(404).json({error:'异常不存在'});if(req.user.role==='store'&&Number(row.store_id)!==Number(req.user.storeId))return res.status(403).json({error:'无权限'});const status=String(req.body?.status||'');if(!['open','processing','resolved','ignored'].includes(status))return res.status(400).json({error:'异常状态不合法'});await execSql('UPDATE operational_exceptions SET status=?,note=?,handled_by=?,handled_at=IF(? IN (\'resolved\',\'ignored\'),NOW(),handled_at) WHERE id=?',[status,String(req.body?.note||''),req.user.id||null,status,row.id]);await log(req,'update','operational_exceptions',row.id,{status});changed();res.json((await q('SELECT e.*,s.name AS store_name,u.name AS handled_by_name FROM operational_exceptions e JOIN stores s ON s.id=e.store_id LEFT JOIN users u ON u.id=e.handled_by WHERE e.id=?',[row.id]))[0])});


function isoWeekRange(key){const m=/(\d{4})-W(\d{2})/.exec(String(key||''));if(!m)return null;const year=Number(m[1]),week=Number(m[2]),jan4=new Date(Date.UTC(year,0,4)),day=jan4.getUTCDay()||7,monday=new Date(jan4);monday.setUTCDate(jan4.getUTCDate()-day+1+(week-1)*7);const sunday=new Date(monday);sunday.setUTCDate(monday.getUTCDate()+6);return {from:monday.toISOString().slice(0,10),to:sunday.toISOString().slice(0,10)}}
function monthRange(key){const m=/(\d{4})-(\d{2})/.exec(String(key||''));if(!m)return null;const year=Number(m[1]),month=Number(m[2]);if(month<1||month>12)return null;const from=`${year}-${String(month).padStart(2,'0')}-01`,last=new Date(Date.UTC(year,month,0));return {from,to:last.toISOString().slice(0,10)}}
function reviewRange(type,key){return type==='month'?monthRange(key):isoWeekRange(key)}
app.get('/api/review-period-data', auth(), async (req,res)=>{const type=String(req.query.periodType||'week'),current=reviewRange(type,req.query.periodKey),compare=reviewRange(type,req.query.compareKey);if(!current||!compare)return res.status(400).json({error:type==='month'?'月周期格式应为 YYYY-MM':'周周期格式应为 YYYY-Www'});const storeId=req.user.role==='store'?Number(req.user.storeId):(req.query.storeId&&req.query.storeId!=='all'?Number(req.query.storeId):null);const scope=storeId?' AND store_id=?':'';const baseParams=storeId?[current.from,current.to,storeId]:[current.from,current.to],compareParams=storeId?[compare.from,compare.to,storeId]:[compare.from,compare.to];const reports=await q(`SELECT r.*,s.name AS store_name FROM daily_reports r JOIN stores s ON s.id=r.store_id WHERE r.report_date BETWEEN ? AND ?${storeId?' AND r.store_id=?':''} ORDER BY r.report_date`,baseParams);const compareReports=await q(`SELECT r.*,s.name AS store_name FROM daily_reports r JOIN stores s ON s.id=r.store_id WHERE r.report_date BETWEEN ? AND ?${storeId?' AND r.store_id=?':''} ORDER BY r.report_date`,compareParams);const tasks=await q(`SELECT t.*,s.name AS store_name FROM tasks t JOIN stores s ON s.id=t.store_id WHERE t.task_date BETWEEN ? AND ?${storeId?' AND t.store_id=?':''} ORDER BY t.task_date`,baseParams);const compareTasks=await q(`SELECT t.*,s.name AS store_name FROM tasks t JOIN stores s ON s.id=t.store_id WHERE t.task_date BETWEEN ? AND ?${storeId?' AND t.store_id=?':''} ORDER BY t.task_date`,compareParams);const orders=await q(`SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.order_date BETWEEN ? AND ?${storeId?' AND o.store_id=?':''} ORDER BY o.order_date`,baseParams);const compareOrders=await q(`SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.order_date BETWEEN ? AND ?${storeId?' AND o.store_id=?':''} ORDER BY o.order_date`,compareParams);const parseRows=rows=>rows.map(r=>({...r,payload:r.payload?json(r.payload):undefined}));res.json({periodType:type,current:{...current,reports:parseRows(reports),tasks,orders},compare:{...compare,reports:parseRows(compareReports),tasks:compareTasks,orders:compareOrders}})});
app.get('/api/reviews', auth(), async (req, res) => {
  const params = []; let where = '1=1';
  if (req.user.role === 'store') { where += ' AND r.store_id=?'; params.push(req.user.storeId); }
  else if (req.query.storeId && req.query.storeId !== 'all') { where += ' AND r.store_id=?'; params.push(Number(req.query.storeId)); }
  if (req.query.periodType) { where += ' AND r.period_type=?'; params.push(req.query.periodType); }
  if (req.query.periodKey) { where += ' AND r.period_key=?'; params.push(req.query.periodKey); }
  res.json((await q(`SELECT r.*,s.name AS store_name,u.name AS author_user_name FROM period_reviews r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.author_id WHERE ${where} ORDER BY r.period_key DESC,r.updated_at DESC LIMIT 300`, params)).map(r=>({...r,manual_metrics:json(r.manual_metrics)||{},auto_snapshot:json(r.auto_snapshot)||{}})));
});
app.post('/api/reviews', auth(['store','ops','admin']), async (req, res) => {
  const storeId = req.user.role === 'store' ? req.user.storeId : Number(req.body.storeId);
  const { periodType, periodKey, title='', content='', highlights='', blockers='', nextActions='', manualMetrics={}, autoSnapshot={} } = req.body;
  if (!storeId || !['week','month'].includes(periodType) || !periodKey || !String(content).trim()) return res.status(400).json({ error: '门店、周期和复盘内容必填' });
  const existing = await q('SELECT id FROM period_reviews WHERE store_id=? AND period_type=? AND period_key=? AND author_id=? LIMIT 1', [storeId, periodType, periodKey, req.user.id || null]);
  let id;
  if (existing.length) { id=existing[0].id; await execSql('UPDATE period_reviews SET title=?,content=?,highlights=?,blockers=?,next_actions=?,manual_metrics=?,auto_snapshot=?,author_role=? WHERE id=?', [title,content,highlights,blockers,nextActions,JSON.stringify(manualMetrics||{}),JSON.stringify(autoSnapshot||{}),req.user.role,id]); }
  else { id=(await execSql('INSERT INTO period_reviews(store_id,author_id,author_role,period_type,period_key,title,content,highlights,blockers,next_actions,manual_metrics,auto_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [storeId,req.user.id||null,req.user.role,periodType,periodKey,title,content,highlights,blockers,nextActions,JSON.stringify(manualMetrics||{}),JSON.stringify(autoSnapshot||{})])).insertId; }
  await log(req, existing.length ? 'update' : 'create', 'period_reviews', id, { storeId, periodType, periodKey }); changed(); res.json((await q('SELECT r.*,s.name AS store_name FROM period_reviews r JOIN stores s ON s.id=r.store_id WHERE r.id=?',[id]))[0]);
});
app.delete('/api/reviews/:id', auth(['ops','admin','store']), verifyActionPassword, async (req,res) => { const rows=await q('SELECT * FROM period_reviews WHERE id=?',[req.params.id]); if(!rows.length)return res.status(404).json({error:'复盘不存在'}); if(req.user.role==='store'&&(rows[0].store_id!==req.user.storeId||rows[0].author_id!==req.user.id))return res.status(403).json({error:'无权限'}); await execSql('DELETE FROM period_reviews WHERE id=?',[req.params.id]); await log(req,'delete','period_reviews',req.params.id); changed(); res.json({ok:true}); });
app.get('/api/annotations', auth(), async (req,res) => {
  const params=[]; let where='1=1';
  if(req.user.role==='store'){where+=' AND a.store_id=?';params.push(req.user.storeId)} else if(req.query.storeId&&req.query.storeId!=='all'){where+=' AND a.store_id=?';params.push(Number(req.query.storeId))}
  if(req.query.month){where+=" AND DATE_FORMAT(a.annotation_date,'%Y-%m')=?";params.push(req.query.month)}
  res.json(await q(`SELECT a.*,s.name AS store_name FROM calendar_annotations a JOIN stores s ON s.id=a.store_id WHERE ${where} ORDER BY a.annotation_date DESC,a.created_at DESC LIMIT 500`,params));
});
app.post('/api/annotations', auth(['store','ops','admin']), async (req,res)=>{ const storeId=req.user.role==='store'?req.user.storeId:Number(req.body.storeId); const {date,type='note',title='',content='',reminderAt=null}=req.body; if(!storeId||!date||!String(content).trim())return res.status(400).json({error:'日期和标注内容必填'}); const r=await execSql('INSERT INTO calendar_annotations(store_id,annotation_date,author_id,author_name,annotation_type,title,content,reminder_at) VALUES(?,?,?,?,?,?,?,?)',[storeId,date,req.user.id||null,req.user.name,type,title,content,reminderAt||null]); await log(req,'create','calendar_annotations',r.insertId,{storeId,date,type});changed();res.json((await q('SELECT a.*,s.name AS store_name FROM calendar_annotations a JOIN stores s ON s.id=a.store_id WHERE a.id=?',[r.insertId]))[0]); });
app.patch('/api/annotations/:id', auth(['store','ops','admin']), verifyActionPassword, async(req,res)=>{const rows=await q('SELECT * FROM calendar_annotations WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({error:'标注不存在'});if(req.user.role==='store'&&(rows[0].store_id!==req.user.storeId||rows[0].author_id!==req.user.id))return res.status(403).json({error:'无权限'});const {type,title='',content,reminderAt=null,status}=req.body;await execSql('UPDATE calendar_annotations SET annotation_type=COALESCE(?,annotation_type),title=COALESCE(?,title),content=COALESCE(?,content),reminder_at=?,status=COALESCE(?,status) WHERE id=?',[type||null,title,content||null,reminderAt||null,status||null,req.params.id]);await log(req,'update','calendar_annotations',req.params.id,req.body);changed();res.json({ok:true});});
app.delete('/api/annotations/:id', auth(['store','ops','admin']), verifyActionPassword, async(req,res)=>{const rows=await q('SELECT * FROM calendar_annotations WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({error:'标注不存在'});if(req.user.role==='store'&&(rows[0].store_id!==req.user.storeId||rows[0].author_id!==req.user.id))return res.status(403).json({error:'无权限'});await execSql('DELETE FROM calendar_annotations WHERE id=?',[req.params.id]);await log(req,'delete','calendar_annotations',req.params.id);changed();res.json({ok:true});});
app.get('/api/issues', auth(), async (req, res) => { const params = []; let where = ''; if (req.user.role === 'store') { where = 'WHERE i.store_id=?'; params.push(req.user.storeId); } res.json(await q(`SELECT i.*,s.name AS store_name FROM issues i LEFT JOIN stores s ON s.id=i.store_id ${where} ORDER BY i.created_at DESC LIMIT 300`, params)); });
app.post('/api/issues', auth(['store','ops','admin']), async (req, res) => { const storeId=req.user.role==='store'?req.user.storeId:Number(req.body.storeId); const { type = '问题', content = '' } = req.body; if (!storeId || !String(content).trim()) return res.status(400).json({ error: '门店和反馈内容必填' }); const r = await execSql('INSERT INTO issues(store_id,submitter_name,type,content) VALUES(?,?,?,?)', [storeId, req.user.name, type, content]); await log(req, 'create', 'issues', r.insertId); changed(); res.json((await q('SELECT * FROM issues WHERE id=?', [r.insertId]))[0]); });
app.patch('/api/issues/:id', auth(['store','ops','admin']), async (req, res) => { const rows=await q('SELECT * FROM issues WHERE id=?',[req.params.id]); if(!rows.length)return res.status(404).json({error:'反馈不存在'}); if(req.user.role==='store'&&rows[0].store_id!==req.user.storeId)return res.status(403).json({error:'无权限'}); const {type,content,status,note}=req.body; await execSql("UPDATE issues SET type=COALESCE(?,type),content=COALESCE(?,content),status=COALESCE(?,status),handler_id=CASE WHEN ? IS NOT NULL THEN ? ELSE handler_id END,handled_at=CASE WHEN ? IN ('resolved','closed') THEN NOW() ELSE handled_at END,handling_note=COALESCE(?,handling_note) WHERE id=?", [type||null,content||null,status||null,req.user.role==='store'?null:req.user.id,req.user.role==='store'?null:req.user.id,status||null,note||null,req.params.id]); await log(req, 'update', 'issues', req.params.id, { type,content,status,note }); changed(); res.json((await q('SELECT * FROM issues WHERE id=?',[req.params.id]))[0]); });
app.delete('/api/issues/:id', auth(['store','ops','admin']), verifyActionPassword, async (req,res)=>{const rows=await q('SELECT * FROM issues WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({error:'反馈不存在'});if(req.user.role==='store'&&rows[0].store_id!==req.user.storeId)return res.status(403).json({error:'无权限'});await execSql('DELETE FROM issues WHERE id=?',[req.params.id]);await log(req,'delete','issues',req.params.id);changed();res.json({ok:true});});

function orderStoreId(req, requested) {
  if (req.user.role === 'store') return Number(req.user.storeId);
  if (requested !== undefined && requested !== null && requested !== '' && requested !== 'all') return Number(requested);
  return null;
}
async function categoryForStore(storeId, categoryId) { if (categoryId === undefined || categoryId === null || categoryId === '') return null; const rows=await q('SELECT id FROM ordering_categories WHERE id=? AND store_id=?',[Number(categoryId),Number(storeId)]); return rows[0]?.id||null; }
async function requireOrderStore(req, res, requested, createIfMissing = false) {
  const storeId = orderStoreId(req, requested);
  if (!storeId) { res.status(400).json({ error: '请选择门店' }); return null; }
  const rows = await q("SELECT id,name FROM stores WHERE id=? AND status='active'", [storeId]);
  if (!rows.length) { res.status(404).json({ error: '门店不存在或已停用' }); return null; }
  return rows[0];
}
app.get('/api/ordering/bootstrap', auth(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.query.storeId); if (!store) return;
  const date = String(req.query.date || shanghaiDate());
  const categories = await q('SELECT * FROM ordering_categories WHERE store_id=? AND enabled=1 ORDER BY sort_order,id',[store.id]);
  const products = await q('SELECT p.*,c.name AS category_name,c.category_code,c.sort_order AS category_sort FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.store_id=? AND p.enabled=1 ORDER BY COALESCE(c.sort_order,999),c.id,p.sort_order,p.id',[store.id]);
  const tasks = await q('SELECT id,target_value,actual_value,status FROM tasks WHERE store_id=? AND task_date=? LIMIT 1',[store.id,date]);
  const orderRows = await q('SELECT * FROM daily_orders WHERE store_id=? AND order_date=? LIMIT 1',[store.id,date]);
  const order = orderRows[0] || null;
  const items = order ? await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id',[order.id]) : [];
  res.json({store,categories,products,target:tasks[0]||null,order,items});
});
/* V5.3.23 · 智能报货建议（纯函数）：天气系数规则——雨天 ×0.90，雨雪 ×0.85，雾 ×0.95，晴好周末 ×1.05，其余 ×1.00；幅度克制，规则写死在这里 */
const SUGGEST_RAIN_CODES = new Set([51, 53, 55, 61, 63, 65, 66, 67, 80, 81, 82, 95]);
const SUGGEST_SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);
const SUGGEST_FOG_CODES = new Set([45, 48]);
function suggestWeatherFactor(code, isWeekend) {
  if (!Number.isFinite(code)) return { factor: 1, label: '无天气数据' };
  if (SUGGEST_SNOW_CODES.has(code)) return { factor: 0.85, label: '雨雪 ×0.85' };
  if (SUGGEST_RAIN_CODES.has(code)) return { factor: 0.9, label: '雨天 ×0.90' };
  if (SUGGEST_FOG_CODES.has(code)) return { factor: 0.95, label: '雾 ×0.95' };
  if (isWeekend) return { factor: 1.05, label: '晴好周末 ×1.05' };
  return { factor: 1, label: '天气正常 ×1.00' };
}
function suggestQty(lastWeekQty, factor) {
  if (!Number.isFinite(lastWeekQty) || lastWeekQty <= 0) return null;
  return Math.max(0, Math.round(lastWeekQty * factor * 2) / 2);
}
/* V5.3.23 · 智能报货建议：建议量 = 上周同星期几的该产品报货量 × 天气系数；只读接口，现算现用，不写库、不改任何报货单。
   天气取门店表里的 city/lat/lng 走现有 Open-Meteo 代理（与 /api/weather 同缓存）；拿不到上周同日数据时该产品标“暂无参考”，绝不编数。 */
app.get('/api/ordering/suggestions', auth(['store','ops','admin']), async (req,res)=>{
  const store=await requireOrderStore(req,res,req.query.storeId); if(!store)return;
  const DATE_RE=/^\d{4}-\d{2}-\d{2}$/;
  const from=String(req.query.from||''), to=String(req.query.to||'');
  if(!DATE_RE.test(from)||!DATE_RE.test(to)||from>to) return res.status(400).json({error:'日期范围不合法'});
  const days=[]; for(let d=from; d<=to; d=addDays(d,1)) days.push(d);
  if(days.length>14) return res.status(400).json({error:'建议范围最多 14 天'});
  const geo=(await q('SELECT city,lat,lng FROM stores WHERE id=?',[store.id]))[0]||{};
  const lat=Number(geo.lat), lon=Number(geo.lng);
  let wxDaily=null;
  if(Number.isFinite(lat)&&Number.isFinite(lon)){ const w=await getWxForecast(lat,lon,String(geo.city||'')); wxDaily=w&&w.daily?w.daily:null; }
  const wxByDate=new Map();
  if(wxDaily&&Array.isArray(wxDaily.time)&&Array.isArray(wxDaily.weather_code)) wxDaily.time.forEach((t,i)=>wxByDate.set(String(t).slice(0,10),Number(wxDaily.weather_code[i])));
  const products=await q('SELECT p.id,p.sku,p.name,p.unit FROM ordering_products p WHERE p.store_id=? AND p.enabled=1 ORDER BY p.sort_order,p.id',[store.id]);
  const outDays=[];
  for(const date of days){
    const prev=addDays(date,-7);
    const prevItems=await q('SELECT i.product_id,i.quantity FROM daily_order_items i JOIN daily_orders o ON o.id=i.order_id WHERE o.store_id=? AND o.order_date=?',[store.id,prev]);
    const lastByProduct=new Map(prevItems.map(x=>[Number(x.product_id),Number(x.quantity||0)]));
    const code=wxByDate.has(date)?wxByDate.get(date):null;
    const dow=new Date(date+'T00:00:00').getDay();
    const wf=suggestWeatherFactor(code, dow===0||dow===6);
    const items=products.map(p=>{
      const last=lastByProduct.get(Number(p.id));
      const hasRef=Number.isFinite(last)&&last>0;
      const suggested=hasRef?suggestQty(last,wf.factor):null;
      return {productId:Number(p.id), sku:p.sku, name:p.name, unit:p.unit, lastWeekQty:hasRef?last:null, suggestedQty:suggested, hasReference:hasRef, source:hasRef?('上周同日 '+last+p.unit+' × '+wf.label):'暂无参考'};
    });
    outDays.push({date, weekday:dow, weatherCode:code, weatherDesc:code===null?null:(WX_DESC[code]||'阴'), weatherFactor:wf, items});
  }
  res.json({storeId:store.id, from, to, weatherAvailable:wxDaily!==null, days:outDays});
});
app.get('/api/ordering/categories', auth(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;res.json(await q('SELECT * FROM ordering_categories WHERE store_id=? ORDER BY sort_order,id',[store.id]));});
app.get('/api/ordering/products', auth(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;const include=req.query.includeDisabled==='true';res.json(await q(`SELECT p.*,c.name AS category_name,c.category_code FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.store_id=? ${include?'':'AND p.enabled=1'} ORDER BY COALESCE(c.sort_order,999),p.sort_order,p.id`,[store.id]));});
app.post('/api/ordering/categories', auth(['store','ops','admin']), async (req,res) => { const store=await requireOrderStore(req,res,req.body.storeId); if(!store)return; const name=String(req.body.name||'').trim(); const code=String(req.body.categoryCode||('C'+Date.now())).trim().toUpperCase(); if(!name)return res.status(400).json({error:'分类名称必填'}); try { const r=await execSql('INSERT INTO ordering_categories(store_id,category_code,name,sort_order,enabled) VALUES(?,?,?,?,?)',[store.id,code,name,Number(req.body.sortOrder||0),req.body.enabled!==false]); await log(req,'create','ordering_categories',r.insertId,{storeId:store.id,name}); changed(); res.json((await q('SELECT * FROM ordering_categories WHERE id=?',[r.insertId]))[0]); } catch(e){res.status(400).json({error:e.code==='ER_DUP_ENTRY'?'分类名称或代码已存在':'分类创建失败'})} });
app.patch('/api/ordering/categories/:id', auth(['store','ops','admin']), verifyActionPassword, async (req,res) => { const rows=await q('SELECT * FROM ordering_categories WHERE id=?',[req.params.id]); if(!rows.length)return res.status(404).json({error:'分类不存在'}); if(req.user.role==='store'&&Number(rows[0].store_id)!==Number(req.user.storeId))return res.status(403).json({error:'只能管理本门店分类'}); const {name,categoryCode,sortOrder,enabled}=req.body; await execSql('UPDATE ordering_categories SET name=COALESCE(?,name),category_code=COALESCE(?,category_code),sort_order=COALESCE(?,sort_order),enabled=COALESCE(?,enabled) WHERE id=?',[name?String(name).trim():null,categoryCode?String(categoryCode).trim().toUpperCase():null,sortOrder===undefined?null:Number(sortOrder),enabled===undefined?null:!!enabled,req.params.id]); await log(req,'update','ordering_categories',req.params.id,req.body);changed();res.json((await q('SELECT * FROM ordering_categories WHERE id=?',[req.params.id]))[0]); });
app.delete('/api/ordering/categories/:id', auth(['store','ops','admin']), verifyActionPassword, async (req,res) => { const rows=await q('SELECT * FROM ordering_categories WHERE id=?',[req.params.id]); if(!rows.length)return res.status(404).json({error:'分类不存在'}); if(req.user.role==='store'&&Number(rows[0].store_id)!==Number(req.user.storeId))return res.status(403).json({error:'只能管理本门店分类'}); const used=(await q('SELECT COUNT(*) AS count FROM ordering_products WHERE category_id=? AND enabled=1',[req.params.id]))[0].count; if(Number(used))return res.status(409).json({error:'该分类仍有启用产品，请先移动或停用产品'}); await execSql('UPDATE ordering_categories SET enabled=0 WHERE id=?',[req.params.id]); await log(req,'archive','ordering_categories',req.params.id);changed();res.json({ok:true}); });
app.post('/api/ordering/products/clone', auth(['ops','admin']), async (req,res)=>{const sourceId=Number(req.body.sourceStoreId),targetId=Number(req.body.targetStoreId);if(!sourceId||!targetId||sourceId===targetId)return res.status(400).json({error:'请选择不同的来源和目标门店'});const source=(await q("SELECT id,name FROM stores WHERE id=? AND status='active'",[sourceId]))[0];const target=(await q("SELECT id,name FROM stores WHERE id=? AND status='active'",[targetId]))[0];if(!source||!target)return res.status(404).json({error:'门店不存在或已停用'});const categories=await q('SELECT * FROM ordering_categories WHERE store_id=?',[sourceId]);const map={};for(const c of categories){const r=await execSql('INSERT INTO ordering_categories(store_id,category_code,name,sort_order,enabled) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id),name=VALUES(name),sort_order=VALUES(sort_order),enabled=VALUES(enabled)',[targetId,c.category_code,c.name,c.sort_order,c.enabled]);map[c.id]=r.insertId}const products=await q('SELECT * FROM ordering_products WHERE store_id=?',[sourceId]);for(const p of products)await execSql('INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order,enabled,note) VALUES(?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE category_id=VALUES(category_id),name=VALUES(name),unit=VALUES(unit),unit_price=VALUES(unit_price),sort_order=VALUES(sort_order),enabled=VALUES(enabled),note=VALUES(note)',[targetId,map[p.category_id]||null,p.sku,p.name,p.unit,p.unit_price,p.sort_order,p.enabled,p.note]);await log(req,'clone','ordering_products',targetId,{sourceStoreId:sourceId,productCount:products.length});changed();res.json({ok:true,source:source.name,target:target.name,count:products.length});});
app.post('/api/ordering/products', auth(['store','ops','admin']), async (req,res) => { const store=await requireOrderStore(req,res,req.body.storeId);if(!store)return;const name=String(req.body.name||'').trim(),sku=String(req.body.sku||'').trim(),unitPrice=Number(req.body.unitPrice||0);if(!name||!sku)return res.status(400).json({error:'产品名称和 SKU 必填'});if(!Number.isFinite(unitPrice)||unitPrice<0)return res.status(400).json({error:'单价不能为负数'});const categoryId=await categoryForStore(store.id,req.body.categoryId);if(req.body.categoryId&&categoryId===null)return res.status(400).json({error:'分类不属于当前门店'});try{const r=await execSql('INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order,enabled,note) VALUES(?,?,?,?,?,?,?,?,?)',[store.id,categoryId,sku,name,String(req.body.unit||'个'),unitPrice,Number(req.body.sortOrder||0),req.body.enabled!==false,String(req.body.note||'')]);await log(req,'create','ordering_products',r.insertId,{storeId:store.id,sku,name});changed();res.json((await q('SELECT p.*,c.name AS category_name FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.id=?',[r.insertId]))[0]);}catch(e){res.status(400).json({error:e.code==='ER_DUP_ENTRY'?'该 SKU 已存在':'产品创建失败'})}});
app.get('/api/ordering/products/export.xlsx', authQuery(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.query.storeId);
  if (!store) return;
  const rows = await q(`SELECT p.sku,p.name,c.category_code,c.name AS category_name,p.unit,p.unit_price,p.sort_order,p.enabled,p.note
    FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id
    WHERE p.store_id=? ORDER BY COALESCE(c.sort_order,999),p.sort_order,p.id`, [store.id]);
  const data = rows.map(p => ({
    'SKU': p.sku, '产品名称': p.name, '分类编码': p.category_code || '', '产品分类': p.category_name || '',
    '单位': p.unit || '个', '单价': Number(p.unit_price || 0), '排序': Number(p.sort_order || 0),
    '启用状态': Number(p.enabled) ? '启用' : '停用', '备注': p.note || ''
  }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [{wch:14},{wch:22},{wch:12},{wch:18},{wch:10},{wch:12},{wch:8},{wch:10},{wch:28}];
  XLSX.utils.book_append_sheet(wb, ws, '产品模板');
  const buffer = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
  res.set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename=oneira-products-${store.id}.xlsx`);
  res.send(buffer);
});

app.put('/api/ordering/products/batch', auth(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.body.storeId);
  if (!store) return;
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({error:'没有需要保存的产品修改'});
  const ids = items.map(x => Number(x.id)).filter(Number.isInteger);
  if (ids.length !== items.length || new Set(ids).size !== ids.length) return res.status(400).json({error:'产品列表中存在重复或无效 ID'});
  const placeholders = ids.map(() => '?').join(',');
  const existing = await q(`SELECT * FROM ordering_products WHERE store_id=? AND id IN (${placeholders})`, [store.id, ...ids]);
  if (existing.length !== items.length) return res.status(403).json({error:'只能修改当前门店的产品'});
  const byId = Object.fromEntries(existing.map(x => [Number(x.id), x]));
  const categories = await q('SELECT id FROM ordering_categories WHERE store_id=?', [store.id]);
  const categoryIds = new Set(categories.map(x => Number(x.id)));
  const seen = new Set();
  const normalized = [];
  for (const [index,item] of items.entries()) {
    const id = Number(item.id), old = byId[id];
    const sku = String(item.sku ?? '').trim(), name = String(item.name ?? '').trim(), unit = String(item.unit ?? '个').trim() || '个';
    const price = Number(item.unitPrice);
    const categoryId = item.categoryId === null || item.categoryId === '' || item.categoryId === undefined ? null : Number(item.categoryId);
    if (!sku || !name) return res.status(400).json({error:`第 ${index + 1} 行 SKU 和产品名称必填`});
    if (!Number.isFinite(price) || price < 0) return res.status(400).json({error:`${name} 的单价必须是非负数字`});
    if (categoryId !== null && !categoryIds.has(categoryId)) return res.status(400).json({error:`${name} 的分类不属于当前门店`});
    const key = sku.toLowerCase();
    if (seen.has(key)) return res.status(400).json({error:`SKU ${sku} 在本次修改中重复`});
    seen.add(key);
    normalized.push({id,sku,name,unit,price,categoryId,sortOrder:item.sortOrder===undefined?old.sort_order:Number(item.sortOrder),enabled:item.enabled===undefined?!!old.enabled:!!item.enabled,note:item.note===undefined?String(old.note||''):String(item.note||'')});
  }
  const other = await q(`SELECT id,sku FROM ordering_products WHERE store_id=? AND id NOT IN (${placeholders})`, [store.id, ...ids]);
  const otherSkus = new Map(other.map(x => [String(x.sku).toLowerCase(), x]));
  for (const item of normalized) if (otherSkus.has(item.sku.toLowerCase())) return res.status(400).json({error:`SKU ${item.sku} 已被当前门店其他产品使用`});
  try {
    await inTransaction(async ({exec}) => {
      for (const item of normalized) {
        const result = await exec(`UPDATE ordering_products SET category_id=?,sku=?,name=?,unit=?,unit_price=?,sort_order=?,enabled=?,note=? WHERE id=? AND store_id=?`, [item.categoryId,item.sku,item.name,item.unit,item.price,item.sortOrder,item.enabled,item.note,item.id,store.id]);
        if (result.affectedRows !== 1) throw Error('产品在保存期间发生变化');
      }
    });
  } catch (e) { return res.status(400).json({error:e.code==='ER_DUP_ENTRY'?'SKU 已存在，未保存任何修改':'批量保存失败，未保存任何修改'}); }
  try { await log(req,'batch_update','ordering_products',`store:${store.id}`,{storeId:store.id,count:normalized.length,ids}); } catch (e) { console.error('batch product audit log failed', e); }
  changed();
  res.json({ok:true,count:normalized.length,products:await q(`SELECT p.*,c.name AS category_name,c.category_code FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.store_id=? ORDER BY COALESCE(c.sort_order,999),p.sort_order,p.id`,[store.id])});
});

/* V5.3.7 · 每周报货表导入：解析店长填的每周报货表（Sheet1 格式）
   表头行同时含“系统品项名称”和“销售单价”；日期行在表头上方（向上扫最多 5 行，取首个含日期的行；
   实际表里表头在第 4 行、日期在第 2 行，中间隔着星期行，所以不能只看上一行）；日期列为单价列之后
   表头为“数量”的列；产品行按名称匹配，汇总行（总计/差异/预估/西点金额/西点占比）即停。
   V5.3.11 · 自动识别日期列：不再因“数量列超过 7 天”直接报错——先对每列解析日期，只保留能解析出
   日期的列，再按日期值找最长的连续天数段（相邻差 1 天）；选最长的一段（并列选数量非空格最多的段，
   再并列选结束日期最晚的），超过 7 天取前 7 列（按文件列顺序），不足 7 天有几天用几天；其余日期列
   忽略并记入 ignoredDates，在预览里展示。
   纯函数，不依赖数据库；解析逻辑可离线抽取验证。 */
const WEEKLY_ORDER_SUMMARY_LABELS = ['总计','差异','预估','西点金额','西点占比'];
const normCell = v => String(v ?? '').replace(/\s+/g, '');
function parseWeeklyCellDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0,10);
  if (typeof v === 'number' && Number.isFinite(v) && v > 30000 && v < 60000) return new Date(Math.round((v - 25569) * 86400 * 1000)).toISOString().slice(0,10);
  const m = String(v).trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (m) { const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); if (!isNaN(d) && d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3])) return `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`; }
  return null;
}
function parseWeeklyNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  return Number(String(v).replace(/[,￥¥\s]/g, ''));
}
function parseWeeklyOrderWorkbook(wb) {
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    const aoa = XLSX.utils.sheet_to_json(ws, {header:1, defval:'', raw:true});
    if (!aoa.length) continue;
    let headerRow = -1, nameCol = -1, priceCol = -1, catCol = -1;
    for (let r = 0; r < aoa.length; r++) {
      let n = -1, p = -1, c = -1;
      for (let col = 0; col < aoa[r].length; col++) {
        const t = normCell(aoa[r][col]);
        if (t.includes('系统品项名称')) n = col;
        if (t.includes('销售单价')) p = col;
        if (t === '大类') c = col;
      }
      if (n >= 0 && p >= 0) { headerRow = r; nameCol = n; priceCol = p; catCol = c; break; }
    }
    if (headerRow < 0) continue;
    const allQtyCols = [];
    for (let c = priceCol + 1; c < aoa[headerRow].length; c++) if (normCell(aoa[headerRow][c]) === '数量') allQtyCols.push(c);
    if (!allQtyCols.length) continue;
    /* V5.3.11 · 自动识别日期列：对每个数量列从表头上方 5 行内解析日期，只保留能解析出日期的列；
       再按日期值分组，找出最长的连续天数段（相邻两天差 1 天）；选最长的一段（并列时选数量非空格最
       多的段，再并列选结束日期最晚的）；该段超过 7 天时取其前 7 列（按文件列顺序），不足 7 天有几天
       用几天；未被选中的日期列全部忽略，记入 ignoredDates。没有任何数量列能解析出日期时才报错。 */
    let dated = null;
    for (let r = headerRow - 1; r >= Math.max(0, headerRow - 5); r--) {
      const ds = allQtyCols.map(c => parseWeeklyCellDate(aoa[r][c]));
      if (ds.some(d => d)) { dated = allQtyCols.map((c, i) => ({col:c, date:ds[i]})).filter(x => x.date); break; }
    }
    if (!dated || !dated.length) return {error:'未找到日期行，请确认表头上方有日期（Excel 日期或 YYYY-MM-DD）'};
    const dayDiff = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
    const sorted = [...dated].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.col - b.col);
    const runs = [];
    for (const x of sorted) {
      const last = runs[runs.length - 1];
      if (last && dayDiff(last[last.length - 1].date, x.date) === 1) last.push(x);
      else runs.push([x]);
    }
    const nonEmptyQty = cols => {
      let n = 0;
      for (let r = headerRow + 1; r < aoa.length; r++) {
        if (WEEKLY_ORDER_SUMMARY_LABELS.includes(String(aoa[r][priceCol] ?? '').trim())) break;
        if (String(aoa[r][nameCol] ?? '').trim() === '') continue;
        for (const x of cols) { const v = aoa[r][x.col]; if (v !== '' && v !== null && v !== undefined) n++; }
      }
      return n;
    };
    let best = runs[0];
    for (const run of runs) {
      if (run.length > best.length) best = run;
      else if (run.length === best.length && run !== best) {
        const cRun = nonEmptyQty(run), cBest = nonEmptyQty(best);
        if (cRun > cBest || (cRun === cBest && run[run.length - 1].date > best[best.length - 1].date)) best = run;
      }
    }
    const chosen = [...best].sort((a, b) => a.col - b.col).slice(0, 7);
    const qtyCols = chosen.map(x => x.col);
    const dates = chosen.map(x => x.date);
    const ignoredDates = dated.filter(x => !qtyCols.includes(x.col)).map(x => x.date);
    const products = [], errors = [];
    let carryCat = '';
    for (let r = headerRow + 1; r < aoa.length; r++) {
      const row = aoa[r];
      const priceLabel = String(row[priceCol] ?? '').trim();
      if (WEEKLY_ORDER_SUMMARY_LABELS.includes(priceLabel)) break;
      const name = String(row[nameCol] ?? '').trim();
      if (!name) continue;
      const catRaw = catCol >= 0 ? String(row[catCol] ?? '').trim() : '';
      if (catRaw) carryCat = catRaw;
      const price = parseWeeklyNumber(row[priceCol]);
      if (price === null || !Number.isFinite(price) || price < 0) { errors.push({line:r + 1, message:`${name}：销售单价无效`}); continue; }
      const quantities = [];
      let bad = false;
      for (const c of qtyCols) {
        const qv = parseWeeklyNumber(row[c]);
        if (qv === null) { quantities.push(0); continue; }
        if (!Number.isFinite(qv) || qv < 0) { errors.push({line:r + 1, message:`${name}：数量必须是非负数字`}); bad = true; break; }
        quantities.push(qv);
      }
      if (bad) continue;
      products.push({line:r + 1, name, price, category:carryCat, quantities});
    }
    const seen = new Set(), deduped = [];
    for (const p of products) {
      const k = normCell(p.name).toLowerCase();
      if (seen.has(k)) { errors.push({line:p.line, message:`${p.name}：在表中重复出现，只保留第一次出现`}); continue; }
      seen.add(k); deduped.push(p);
    }
    if (!deduped.length) return {error:'未识别到产品行，请确认表格格式'};
    return {sheet:sheetName, headerRow, dates, products:deduped, errors, ignoredDates};
  }
  return {error:'未找到每周报货表（表头需同时含“系统品项名称”和“销售单价”）'};
}
/* V5.3.7 · 每周报货表导入：按名称匹配该店产品、同步价格、按日写入报货（草稿）。
   预览只校验不写库；确认写入时一个事务内完成：新建分类/产品 → 更新价格 → 按日保存订单（用表里数量替换当日原有报货）。
   注意与 PUT /api/ordering/orders/:date 的区别：PUT 会沿用已有订单行的旧价格快照，本导入按刚同步的新单价重算金额。 */
app.post('/api/ordering/orders/import-weekly', auth(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.body.storeId);
  if (!store) return;
  const encoded = String(req.body.fileBase64 || '').replace(/^data:.*?;base64,/, '');
  if (!encoded) return res.status(400).json({error:'没有收到 Excel 文件'});
  let wb;
  try { wb = XLSX.read(Buffer.from(encoded,'base64'), {type:'buffer', cellDates:false}); }
  catch (e) { return res.status(400).json({error:'Excel 无法读取，请使用 .xlsx 或 .xls 文件'}); }
  const parsed = parseWeeklyOrderWorkbook(wb);
  if (parsed.error) return res.status(400).json({error:parsed.error});
  const {dates, products, errors, ignoredDates} = parsed;
  const categories = await q('SELECT id,name,category_code FROM ordering_categories WHERE store_id=?', [store.id]);
  const catByName = new Map(categories.map(x => [normCell(x.name).toLowerCase(), x]));
  const catById = new Map(categories.map(x => [Number(x.id), x]));
  const existing = await q('SELECT * FROM ordering_products WHERE store_id=?', [store.id]);
  const byName = new Map(), ambiguous = new Set();
  for (const p of existing) {
    const k = normCell(p.name).toLowerCase();
    if (byName.has(k)) ambiguous.add(k); else byName.set(k, p);
  }
  const newCatNames = [];
  const resolved = [];
  for (const p of products) {
    const k = normCell(p.name).toLowerCase();
    if (ambiguous.has(k)) { errors.push({line:p.line, message:`${p.name}：门店内有多个同名产品，请先处理`}); continue; }
    const old = byName.get(k);
    if (old) {
      resolved.push({...p, status:Number(old.unit_price) === Number(p.price) ? 'matched' : 'priceChanged', oldPrice:Number(old.unit_price), productId:old.id, categoryId:old.category_id, categoryName:(catById.get(Number(old.category_id))?.name) || '其他', reenabled:Number(old.enabled) === 0});
    } else {
      let categoryId = null, categoryName = p.category || '其他', willCreateCategory = false;
      if (p.category) {
        const c = catByName.get(normCell(p.category).toLowerCase());
        if (c) { categoryId = c.id; categoryName = c.name; }
        else { willCreateCategory = true; if (!newCatNames.includes(p.category)) newCatNames.push(p.category); }
      }
      resolved.push({...p, status:'created', oldPrice:null, productId:null, categoryId, categoryName, willCreateCategory, reenabled:false});
    }
  }
  let autoN = 0;
  const skuTaken = new Set(existing.map(x => String(x.sku || '').toLowerCase()));
  for (const x of existing) { const m = String(x.sku || '').match(/^AUTO-(\d+)$/i); if (m) autoN = Math.max(autoN, Number(m[1])); }
  for (const p of resolved) {
    if (p.status !== 'created') continue;
    let sku;
    do { sku = 'AUTO-' + String(++autoN).padStart(3,'0'); } while (skuTaken.has(sku.toLowerCase()));
    skuTaken.add(sku.toLowerCase());
    p.newSku = sku;
  }
  const counts = {matched:0, created:0, priceChanged:0};
  for (const p of resolved) counts[p.status === 'matched' ? 'matched' : p.status === 'created' ? 'created' : 'priceChanged']++;
  const daily = dates.map((date, j) => {
    let totalQty = 0, totalAmount = 0;
    for (const p of resolved) { const qv = Number(p.quantities[j] || 0); if (qv > 0) { totalQty += qv; totalAmount += qv * Number(p.price); } }
    return {date, totalQty, totalAmount:Math.round(totalAmount * 100) / 100, overwritten:false, overwrittenStatus:null};
  });
  const prior = await q(`SELECT order_date,status FROM daily_orders WHERE store_id=? AND order_date IN (${dates.map(() => '?').join(',')})`, [store.id, ...dates]);
  for (const o of prior) {
    const d = daily.find(x => x.date === String(o.order_date).slice(0,10));
    if (d) { d.overwritten = true; d.overwrittenStatus = o.status; }
  }
  const payload = {ok:true, preview:req.body.preview === true, storeId:store.id, sheet:parsed.sheet, dates, ignoredDates:ignoredDates || [], rows:products.length, validCount:resolved.length, errors, counts,
    products:resolved.map(p => ({line:p.line, name:p.name, price:p.price, oldPrice:p.oldPrice, category:p.categoryName, status:p.status, sku:p.newSku || undefined, reenabled:p.reenabled})),
    daily, overwritten:daily.filter(d => d.overwritten).map(d => ({date:d.date, status:d.overwrittenStatus}))};
  if (req.body.preview !== true) {
    if (errors.length) return res.status(400).json({error:'报货表存在异常行，请修正后重新导入', ...payload});
    try {
      const result = await inTransaction(async ({q:tq, exec}) => {
        const catIds = new Map([...catByName].map(([k, v]) => [k, Number(v.id)]));
        let catCodeN = 0;
        for (const c of categories) { const m = String(c.category_code || '').match(/^AUTO(\d+)$/i); if (m) catCodeN = Math.max(catCodeN, Number(m[1])); }
        const catCodes = new Set(categories.map(x => String(x.category_code || '').toLowerCase()));
        let catSort = Math.max(0, ...categories.map(x => Number(x.sort_order || 0)));
        for (const name of newCatNames) {
          let code;
          do { code = 'AUTO' + (++catCodeN); } while (catCodes.has(code.toLowerCase()));
          catCodes.add(code.toLowerCase());
          catSort += 10;
          const r = await exec('INSERT INTO ordering_categories(store_id,category_code,name,sort_order,enabled) VALUES(?,?,?,?,1)', [store.id, code, name, catSort]);
          catIds.set(normCell(name).toLowerCase(), r.insertId);
        }
        const prodByKey = new Map();
        let prodSort = Math.max(0, ...existing.map(x => Number(x.sort_order || 0)));
        for (const p of resolved) {
          if (p.status === 'created') {
            const catId = p.category ? (catIds.get(normCell(p.category).toLowerCase()) ?? null) : null;
            prodSort += 1;
            const r = await exec('INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order,enabled,note) VALUES(?,?,?,?,?,?,?,?,?)', [store.id, catId, p.newSku, p.name, '个', p.price, prodSort, 1, '']);
            prodByKey.set(normCell(p.name).toLowerCase(), {id:r.insertId, sku:p.newSku, name:p.name, categoryName:p.categoryName, unit:'个', unitPrice:p.price, sortOrder:prodSort});
          } else {
            await exec('UPDATE ordering_products SET unit_price=?, enabled=1 WHERE id=?', [p.price, p.productId]);
            const old = byName.get(normCell(p.name).toLowerCase());
            prodByKey.set(normCell(p.name).toLowerCase(), {id:old.id, sku:old.sku, name:old.name, categoryName:p.categoryName, unit:old.unit, unitPrice:p.price, sortOrder:old.sort_order});
          }
        }
        let daysWritten = 0;
        for (let j = 0; j < dates.length; j++) {
          const date = dates[j];
          const items = [];
          let totalQty = 0, totalAmount = 0;
          for (const p of resolved) {
            const qv = Number(p.quantities[j] || 0);
            if (!(qv > 0)) continue;
            const prod = prodByKey.get(normCell(p.name).toLowerCase());
            const amount = Math.round(qv * Number(prod.unitPrice) * 100) / 100;
            totalQty += qv; totalAmount += amount;
            items.push([prod.id, prod.sku, prod.name, prod.categoryName, prod.unit, prod.unitPrice, qv, amount, prod.sortOrder]);
          }
          totalAmount = Math.round(totalAmount * 100) / 100;
          const locked = (await tq('SELECT id,target_value FROM daily_orders WHERE store_id=? AND order_date=? FOR UPDATE', [store.id, date]))[0];
          if (!locked && totalQty <= 0) continue;
          let id;
          if (locked) {
            id = locked.id;
            await exec("UPDATE daily_orders SET target_value=?,status='draft',total_quantity=?,total_amount=?,submitted_by=?,submitted_by_name=? WHERE id=?", [Number(locked.target_value || 0), totalQty, totalAmount, req.user.id || null, req.user.name, id]);
            await exec('DELETE FROM daily_order_items WHERE order_id=?', [id]);
          } else {
            id = (await exec("INSERT INTO daily_orders(store_id,order_date,target_value,status,total_quantity,total_amount,created_by,submitted_by,submitted_by_name,submitted_at) VALUES(?,?,0,'draft',?,?,?,?,?,NULL)", [store.id, date, totalQty, totalAmount, req.user.id || null, req.user.id || null, req.user.name])).insertId;
          }
          for (const item of items) await exec('INSERT INTO daily_order_items(order_id,product_id,sku,product_name,category_name,unit,unit_price,quantity,amount,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?)', [id, ...item]);
          daysWritten++;
        }
        await exec('INSERT INTO ordering_imports(store_id,source_name,row_count,summary,imported_by) VALUES(?,?,?,?,?)', [store.id, String(req.body.sourceName || '每周报货表'), resolved.length, JSON.stringify({...counts, dates, mode:'weekly'}), req.user.id || null]);
        return {daysWritten};
      });
      try { await log(req,'import','daily_orders',store.id,{storeId:store.id,dates,...counts,daysWritten:result.daysWritten}); } catch (e) { console.error('weekly order import audit log failed', e); }
      changed();
      return res.json({...payload, preview:false, daysWritten:result.daysWritten});
    } catch (e) { return res.status(400).json({error:e.code === 'ER_DUP_ENTRY' ? '产品或分类重复，未导入任何数据' : '报货表导入失败，未导入任何数据'}); }
  }
  res.json(payload);
});
app.post('/api/ordering/products/import-xlsx', auth(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.body.storeId);
  if (!store) return;
  const encoded = String(req.body.fileBase64 || '').replace(/^data:.*?;base64,/, '');
  if (!encoded) return res.status(400).json({error:'没有收到 Excel 文件'});
  let rows;
  try {
    const workbook = XLSX.read(Buffer.from(encoded,'base64'), {type:'buffer', cellDates:false});
    const first = workbook.SheetNames[0];
    if (!first) throw Error('Excel 没有工作表');
    rows = XLSX.utils.sheet_to_json(workbook.Sheets[first], {defval:'', raw:false});
  } catch (e) { return res.status(400).json({error:'Excel 无法读取，请使用 .xlsx 或 .xls 文件'}); }
  if (!rows.length) return res.status(400).json({error:'Excel 中没有产品数据'});
  const categories = await q('SELECT id,category_code,name FROM ordering_categories WHERE store_id=?', [store.id]);
  const byCode = new Map(categories.map(x => [String(x.category_code||'').trim().toLowerCase(), x]));
  const byName = new Map(categories.map(x => [String(x.name||'').trim().toLowerCase(), x]));
  const existing = await q('SELECT * FROM ordering_products WHERE store_id=?', [store.id]);
  const bySku = new Map(existing.map(x => [String(x.sku||'').trim().toLowerCase(), x]));
  const seen = new Set(), valid = [], errors = [];
  const pick = (row, names) => { for (const name of names) if (row[name] !== undefined && String(row[name]).trim() !== '') return row[name]; return ''; };
  for (const [i,row] of rows.entries()) {
    const line = i + 2, sku = String(pick(row,['SKU','sku','产品SKU'])).trim(), name = String(pick(row,['产品名称','产品名','name','名称'])).trim();
    const categoryCode = String(pick(row,['分类编码','categoryCode','分类代码'])).trim();
    const categoryName = String(pick(row,['产品分类','分类名称','categoryName'])).trim();
    const unit = String(pick(row,['单位','unit']) || '个').trim() || '个';
    const rawPrice = pick(row,['单价','unitPrice','价格']);
    const price = Number(String(rawPrice).replace(/[,￥¥\s]/g,''));
    const sortOrder = Number(pick(row,['排序','sortOrder']) || i + 1);
    const enabledRaw = String(pick(row,['启用状态','enabled','状态'])).trim().toLowerCase();
    const enabled = enabledRaw ? !['停用','禁用','否','0','false','disabled'].includes(enabledRaw) : true;
    const note = String(pick(row,['备注','note']));
    if (!sku || !name) { errors.push({line,message:'SKU 和产品名称必填'}); continue; }
    if (!Number.isFinite(price) || price < 0) { errors.push({line,message:'单价必须是非负数字'}); continue; }
    const key = sku.toLowerCase();
    if (seen.has(key)) { errors.push({line,message:`SKU ${sku} 在 Excel 中重复`}); continue; }
    seen.add(key);
    const category = categoryCode ? byCode.get(categoryCode.toLowerCase()) : (categoryName ? byName.get(categoryName.toLowerCase()) : null);
    if ((categoryCode || categoryName) && !category) { errors.push({line,message:`分类 ${categoryCode || categoryName} 不属于当前门店`}); continue; }
    valid.push({sku,name,categoryId:category?.id||null,unit,unitPrice:price,sortOrder:Number.isFinite(sortOrder)?sortOrder:i+1,enabled,note,old:bySku.get(key)||null,line});
  }
  const duplicates = valid.filter(x => bySku.has(x.sku.toLowerCase()) && String(bySku.get(x.sku.toLowerCase()).sku).toLowerCase() !== x.sku.toLowerCase());
  if (duplicates.length) for (const x of duplicates) errors.push({line:x.line,message:`SKU ${x.sku} 与现有产品冲突`});
  const dedupValid = valid.filter(x => !duplicates.includes(x));
  const compare = (x) => { const o=x.old; if(!o)return 'created'; return Number(o.category_id||0)===Number(x.categoryId||0)&&String(o.sku)===x.sku&&String(o.name)===x.name&&String(o.unit)===x.unit&&Number(o.unit_price)===Number(x.unitPrice)&&Number(o.sort_order)===Number(x.sortOrder)&&!!o.enabled===!!x.enabled&&String(o.note||'')===String(x.note||'')?'unchanged':'updated'; };
  const counts = dedupValid.reduce((a,x)=>(a[compare(x)]++,a),{created:0,updated:0,unchanged:0});
  if (req.body.preview !== true) {
    if (errors.length) return res.status(400).json({error:'Excel 存在异常行，请修正后重新导入',errors,counts,validCount:dedupValid.length});
    try {
      await inTransaction(async ({exec}) => {
        for (const x of dedupValid) await exec(`INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order,enabled,note) VALUES(?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE category_id=VALUES(category_id),name=VALUES(name),unit=VALUES(unit),unit_price=VALUES(unit_price),sort_order=VALUES(sort_order),enabled=VALUES(enabled),note=VALUES(note)`,[store.id,x.categoryId,x.sku,x.name,x.unit,x.unitPrice,x.sortOrder,x.enabled,x.note]);
        await exec('INSERT INTO ordering_imports(store_id,source_name,row_count,summary,imported_by) VALUES(?,?,?,?,?)',[store.id,String(req.body.sourceName||'Excel 产品模板'),rows.length,JSON.stringify({...counts,errorCount:errors.length,mode:'incremental'}),req.user.id||null]);
      });
    } catch (e) { return res.status(400).json({error:e.code==='ER_DUP_ENTRY'?'SKU 重复，未导入任何数据':'Excel 导入失败，未导入任何数据'}); }
    try { await log(req,'import','ordering_products','xlsx',{storeId:store.id,rowCount:rows.length,...counts,errorCount:errors.length}); } catch (e) { console.error('xlsx product audit log failed', e); }
    changed();
  }
  res.json({ok:true,preview:req.body.preview===true,rows:rows.length,validCount:dedupValid.length,errors,counts,storeId:store.id});
});

app.patch('/api/ordering/products/:id', auth(['store','ops','admin']), verifyActionPassword, async (req,res) => {const rows=await q('SELECT * FROM ordering_products WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({error:'产品不存在'});if(req.user.role==='store'&&Number(rows[0].store_id)!==Number(req.user.storeId))return res.status(403).json({error:'只能管理本门店产品'});const b=req.body;const categoryId=await categoryForStore(rows[0].store_id,b.categoryId===undefined?rows[0].category_id:b.categoryId);if(b.categoryId!==undefined&&categoryId===null)return res.status(400).json({error:'分类不属于当前门店'});if(b.unitPrice!==undefined&&(Number(b.unitPrice)<0||!Number.isFinite(Number(b.unitPrice))))return res.status(400).json({error:'单价不能为负数'});await execSql('UPDATE ordering_products SET category_id=?,sku=COALESCE(?,sku),name=COALESCE(?,name),unit=COALESCE(?,unit),unit_price=COALESCE(?,unit_price),sort_order=COALESCE(?,sort_order),enabled=COALESCE(?,enabled),note=COALESCE(?,note) WHERE id=?',[categoryId,b.sku?String(b.sku).trim():null,b.name?String(b.name).trim():null,b.unit?String(b.unit):null,b.unitPrice===undefined?null:Number(b.unitPrice),b.sortOrder===undefined?null:Number(b.sortOrder),b.enabled===undefined?null:!!b.enabled,b.note===undefined?null:String(b.note),req.params.id]);await log(req,'update','ordering_products',req.params.id,b);changed();res.json((await q('SELECT p.*,c.name AS category_name FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.id=?',[req.params.id]))[0]);});
app.delete('/api/ordering/products/:id', auth(['store','ops','admin']), verifyActionPassword, async (req,res) => {const rows=await q('SELECT * FROM ordering_products WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({error:'产品不存在'});if(req.user.role==='store'&&Number(rows[0].store_id)!==Number(req.user.storeId))return res.status(403).json({error:'只能管理本门店产品'});await execSql('UPDATE ordering_products SET enabled=0 WHERE id=?',[req.params.id]);await log(req,'archive','ordering_products',req.params.id);changed();res.json({ok:true});});
app.post('/api/ordering/products/import', auth(['store','ops','admin']), async (req,res) => {
  const store = await requireOrderStore(req,res,req.body.storeId); if (!store) return;
  const products = Array.isArray(req.body.products) ? req.body.products : [];
  if (!products.length) return res.status(400).json({error:'没有可导入的产品'});
  const categories = await q('SELECT id,category_code FROM ordering_categories WHERE store_id=?',[store.id]);
  const byCode = new Map(categories.map(x => [String(x.category_code||'').toLowerCase(), Number(x.id)]));
  const categoryIds = new Set(categories.map(x => Number(x.id))), seen = new Set(), rows = [];
  for (const [i,p] of products.entries()) {
    const sku=String(p.sku||'').trim(), name=String(p.name||'').trim(), price=Number(p.unitPrice||0);
    let categoryId = p.categoryId===undefined || p.categoryId===null || p.categoryId==='' ? (p.categoryCode ? byCode.get(String(p.categoryCode).trim().toLowerCase()) ?? null : null) : Number(p.categoryId);
    if (!sku || !name) return res.status(400).json({error:`第 ${i+1} 行 SKU 和产品名称必填`});
    if (!Number.isFinite(price) || price<0) return res.status(400).json({error:`第 ${i+1} 行单价不能为负数`});
    if (categoryId!==null && !categoryIds.has(categoryId)) return res.status(400).json({error:`第 ${i+1} 行分类不属于当前门店`});
    if (seen.has(sku.toLowerCase())) return res.status(400).json({error:`SKU ${sku} 在导入内容中重复`});
    seen.add(sku.toLowerCase());
    rows.push([store.id,categoryId,sku,name,String(p.unit||'个'),price,Number(p.sortOrder||i+1),p.enabled!==false,String(p.note||'')]);
  }
  try {
    await inTransaction(async ({exec}) => {
      for (const row of rows) await exec('INSERT INTO ordering_products(store_id,category_id,sku,name,unit,unit_price,sort_order,enabled,note) VALUES(?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE category_id=VALUES(category_id),name=VALUES(name),unit=VALUES(unit),unit_price=VALUES(unit_price),sort_order=VALUES(sort_order),enabled=VALUES(enabled),note=VALUES(note)',row);
      await exec('INSERT INTO ordering_imports(store_id,source_name,row_count,summary,imported_by) VALUES(?,?,?,?,?)',[store.id,String(req.body.sourceName||'产品批量导入'),rows.length,JSON.stringify({count:rows.length,mode:'incremental'}),req.user.id||null]);
    });
  } catch (e) { return res.status(400).json({error:e.code==='ER_DUP_ENTRY'?'SKU 重复，未导入任何数据':'产品导入失败，未导入任何数据'}); }
  try { await log(req,'import','ordering_products','batch',{storeId:store.id,count:rows.length}); } catch (e) { console.error('legacy product audit log failed', e); }
  changed(); res.json({ok:true,count:rows.length});
});
app.get('/api/ordering/orders', auth(['store','ops','admin']), async (req,res)=>{const month=String(req.query.month||currentMonth());if(req.query.storeId==='all'&&req.user.role!=='store'){return res.json(await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE DATE_FORMAT(o.order_date,\'%Y-%m\')=? ORDER BY o.order_date DESC',[month]))}const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;res.json(await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND DATE_FORMAT(o.order_date,\'%Y-%m\')=? ORDER BY o.order_date DESC',[store.id,month]));});
// ---- 报货打印 PDF 导出（V5.3.16）----
// html2canvas 保存图片在用户手机 WebView 上三次闪退（与画布大小无关，是 html2canvas
// 本身在手机上撑爆内存），改由服务端用 pdfkit 生成 PDF，手机只下载文件。
// 字体以 base64 文本存在仓库里（server/fonts/NotoSansSC-Regular.otf.b64）：
// 推送工具只能传 UTF-8 文本文件，推不了二进制 .otf；首次生成 PDF 时解码一次并缓存。
// 注意这是子集字体（约 0.88MB，3926 字形）：覆盖 GB2312 一级常用字 3755 + 产品图册
// 全部产品名用字 + 仓库界面文本用字；今后若新产品名出现子集外的生僻字会显示缺字，
// 届时用 /tmp/subset-chars.txt 的字符集 + 新产品名重新跑 pyftsubset 生成。
const ORDER_PDF_FONT_B64 = path.join(__dirname, 'server', 'fonts', 'NotoSansSC-Regular.otf.b64');
let _orderPdfFontBuf = null;
function getOrderPdfFont() {
  if (_orderPdfFontBuf) return _orderPdfFontBuf;
  if (!fs.existsSync(ORDER_PDF_FONT_B64)) throw new Error('PDF 字体文件缺失：server/fonts/NotoSansSC-Regular.otf.b64');
  _orderPdfFontBuf = Buffer.from(fs.readFileSync(ORDER_PDF_FONT_B64, 'utf8'), 'base64');
  return _orderPdfFontBuf;
}
const ORDER_PDF_PURPLE = '#7657d9';

function buildOrdersPdfBuffer(model) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, info: { Title: model.title, Author: 'ONEIRA' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      doc.registerFont('NotoSansSC', getOrderPdfFont());
      doc.font('NotoSansSC');
      renderOrdersPdf(doc, model);
    } catch (e) { reject(e); return; }
    doc.end();
  });
}

function renderOrdersPdf(doc, model) {
  const M = 36;
  const W = 841.89 - M * 2;
  const TOP = M;
  const BOTTOM = 595.28 - M;
  const DARK = '#17191d';
  const GRAY = '#555555';
  const LINE = '#c9c4d6';
  const ZEBRA = '#f7f5fb';
  const columns = model.columns;
  const headerH = columns.some(c => c.sub) ? 26 : 18;
  const rowH = model.rowHeight || 22;
  let y = TOP;
  const fit = (text, width, size) => {
    doc.fontSize(size);
    let t = String(text ?? '');
    if (doc.widthOfString(t) <= width) return t;
    while (t.length > 1 && doc.widthOfString(t + '…') > width) t = t.slice(0, -1);
    return t + '…';
  };
  const drawHeader = yy => {
    doc.rect(M, yy, W, headerH).fill(ORDER_PDF_PURPLE);
    let x = M;
    for (const c of columns) {
      if (c.sub) {
        doc.fillColor('#ffffff').fontSize(8.5).text(fit(c.label, c.width - 8, 8.5), x + 4, yy + 3, { width: c.width - 8, align: c.align || 'center' });
        doc.fillColor('#e6e0f7').fontSize(6.5).text(fit(c.sub, c.width - 8, 6.5), x + 4, yy + 14, { width: c.width - 8, align: c.align || 'center' });
      } else {
        doc.fillColor('#ffffff').fontSize(8.5).text(fit(c.label, c.width - 8, 8.5), x + 4, yy + 4, { width: c.width - 8, align: c.align || 'center' });
      }
      x += c.width;
    }
    doc.strokeColor('#9a7fe0').lineWidth(0.5);
    x = M;
    for (let i = 0; i < columns.length - 1; i++) {
      x += columns[i].width;
      doc.moveTo(x, yy).lineTo(x, yy + headerH).stroke();
    }
    return yy + headerH;
  };
  const drawRow = (yy, row, stripe) => {
    if (stripe) doc.rect(M, yy, W, rowH).fill(ZEBRA);
    let x = M;
    row.forEach((cell, i) => {
      const c = columns[i];
      const lines = typeof cell === 'string' ? [{ t: cell, size: 9, bold: !!c.bold }] : cell.lines;
      let ly = yy + (lines.length > 1 ? 4 : 5);
      for (const ln of lines) {
        const size = ln.size || 9;
        doc.fontSize(size).fillColor(ln.color || DARK);
        doc.text(fit(ln.t, c.width - 8, size), x + 4, ly, { width: c.width - 8, align: c.align || 'left' });
        ly += size + 3;
      }
      x += c.width;
    });
    doc.strokeColor(LINE).lineWidth(0.5).moveTo(M, yy + rowH).lineTo(M + W, yy + rowH).stroke();
    return yy + rowH;
  };
  doc.fontSize(16).fillColor(DARK).text(model.title, M, y, { width: W, align: 'left' });
  y = doc.y + 4;
  if (model.subtitle) { doc.fontSize(9).fillColor(GRAY).text(model.subtitle, M, y, { width: W }); y = doc.y + 2; }
  if (model.meta) { doc.fontSize(9).fillColor(DARK).text(model.meta, M, y, { width: W }); y = doc.y + 2; }
  if (model.summary) { doc.fontSize(9).fillColor(GRAY).text(model.summary, M, y, { width: W }); y = doc.y + 8; }
  else y += 6;
  for (const section of model.sections) {
    if (y + 22 + headerH + rowH > BOTTOM) { doc.addPage(); y = TOP; }
    doc.fontSize(11).fillColor(DARK).text(section.heading, M, y, { width: W });
    y = doc.y + 4;
    y = drawHeader(y);
    let stripe = false;
    for (const row of section.rows) {
      if (y + rowH > BOTTOM) {
        doc.addPage(); y = TOP;
        doc.fontSize(11).fillColor(DARK).text(section.heading + '（续）', M, y, { width: W });
        y = doc.y + 4;
        y = drawHeader(y);
        stripe = false;
      }
      y = drawRow(y, row, stripe);
      stripe = !stripe;
    }
    y += 8;
  }
  if (!model.sections.length) {
    doc.fontSize(10).fillColor(GRAY).text('所选日期没有报货明细', M, y, { width: W, align: 'center' });
  }
}

const fmtQtyPdf = v => { const n = Number(v || 0); return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100); };
const weekNamesPdf = ['日', '一', '二', '三', '四', '五', '六'];
const dateLabelPdf = d => d.slice(5) + ' 周' + weekNamesPdf[new Date(d + 'T00:00:00').getDay()];

async function fetchMultiDateOrderData(store, dates) {
  const categoryRows = await q('SELECT name,sort_order FROM ordering_categories WHERE store_id=? AND enabled=1 ORDER BY sort_order,id', [store.id]);
  const categoryOrder = new Map(categoryRows.map((x, i) => [String(x.name), Number(x.sort_order ?? i)]));
  const orders = await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND o.order_date IN (' + dates.map(() => '?').join(',') + ') ORDER BY o.order_date', [store.id, ...dates]);
  const orderByDate = new Map(orders.map(x => [String(x.order_date).slice(0, 10), x]));
  const orderIds = orders.map(x => x.id);
  const items = orderIds.length ? await q('SELECT * FROM daily_order_items WHERE order_id IN (' + orderIds.map(() => '?').join(',') + ') ORDER BY category_name,sort_order,id', orderIds) : [];
  const itemByOrder = new Map();
  for (const item of items) { if (!itemByOrder.has(item.order_id)) itemByOrder.set(item.order_id, []); itemByOrder.get(item.order_id).push(item); }
  const groups = new Map();
  for (const date of dates) {
    const order = orderByDate.get(date);
    for (const item of (order ? itemByOrder.get(order.id) || [] : [])) {
      const key = String(item.category_name || '其他') + '\u0000' + String(item.sku || item.product_name);
      if (!groups.has(key)) groups.set(key, { category: item.category_name || '其他', sku: item.sku || '', name: item.product_name || '', unit: item.unit || '', prices: [], qty: {} });
      const row = groups.get(key);
      row.qty[date] = (row.qty[date] || 0) + Number(item.quantity || 0);
      row.prices.push(Number(item.unit_price || 0));
    }
  }
  const categories = {};
  for (const row of groups.values()) (categories[row.category] ??= []).push(row);
  const sections = Object.entries(categories)
    .sort(([a], [b]) => (categoryOrder.get(a) ?? 9999) - (categoryOrder.get(b) ?? 9999) || a.localeCompare(b, 'zh-CN'))
    .map(([category, list]) => ({
      heading: category + '（' + list.length + ' 个产品）',
      rows: list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN')).map(row => ({
        name: row.name, sku: row.sku, price: row.prices[0] || 0, unit: row.unit,
        qty: dates.map(d => Number(row.qty[d] || 0)),
        total: dates.reduce((n, d) => n + Number(row.qty[d] || 0), 0)
      }))
    }));
  return { sections, orderByDate };
}

async function fetchSingleDateOrderData(store, date) {
  const rows = await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND o.order_date=?', [store.id, date]);
  if (!rows.length) return null;
  const items = await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id', [rows[0].id]);
  const groups = {};
  for (const x of items) (groups[x.category_name] ??= []).push(x);
  return { order: rows[0], sections: Object.entries(groups).map(([cat, list]) => ({ heading: cat, rows: list })) };
}

function multiDatePdfModel(store, dates, data) {
  const W = 841.89 - 72;
  let prodW = 210, unitW = 34, totalW = 46;
  let dateW = (W - prodW - unitW - totalW) / dates.length;
  if (dateW < 34) { prodW = 170; unitW = 30; totalW = 40; dateW = Math.max(30, (W - prodW - unitW - totalW) / dates.length); }
  const columns = [
    { label: '产品 / SKU', width: prodW, align: 'left' },
    { label: '单位', width: unitW, align: 'center' },
    ...dates.map(d => {
      const o = data.orderByDate.get(d);
      return { label: dateLabelPdf(d), sub: o ? (o.status === 'submitted' ? '已提交' : '草稿') : '无报货', width: dateW, align: 'center' };
    }),
    { label: '合计', width: totalW, align: 'center', bold: true }
  ];
  const sections = data.sections.map(s => ({
    heading: s.heading,
    rows: s.rows.map(r => [
      { lines: [{ t: r.name, size: 9, bold: true }, { t: (r.sku ? r.sku + ' · ' : '') + '¥' + Number(r.price || 0).toFixed(2), size: 7, color: '#555555' }] },
      r.unit || '',
      ...r.qty.map(v => (Number(v) ? fmtQtyPdf(v) : '')),
      fmtQtyPdf(r.total)
    ])
  }));
  const summary = dates.map(d => {
    const o = data.orderByDate.get(d);
    return dateLabelPdf(d) + ' ' + (o ? '¥' + Number(o.total_amount || 0).toFixed(0) : '—');
  }).join('　');
  return {
    title: store.name + ' · 多日期后厨出货表',
    subtitle: '产品按分类汇总；横向日期列用于快速核对不同日期出货量',
    meta: '打印日期：' + dates.join('、'),
    summary,
    columns,
    rowHeight: 28,
    sections
  };
}

function singleDatePdfModel(store, date, data) {
  const dateWithWeek = date + ' 周' + weekNamesPdf[new Date(date + 'T00:00:00').getDay()];
  const o = data.order;
  return {
    title: store.name + ' · ' + dateWithWeek + ' 报货单',
    meta: '状态：' + (o.status === 'submitted' ? '已提交' : '草稿') + '　总数量：' + o.total_quantity + '　报货总金额：¥' + Number(o.total_amount || 0).toFixed(2),
    columns: [
      { label: 'SKU', width: 110, align: 'left' },
      { label: '产品', width: 389, align: 'left' },
      { label: '单位', width: 55, align: 'center' },
      { label: '数量', width: 85, align: 'center' },
      { label: '金额', width: 130, align: 'right' }
    ],
    rowHeight: 20,
    sections: data.sections.map(s => ({
      heading: s.heading,
      rows: s.rows.map(x => [String(x.sku || ''), String(x.product_name || ''), String(x.unit || ''), fmtQtyPdf(x.quantity), '¥' + Number(x.amount || 0).toFixed(2)])
    }))
  };
}
app.get('/api/ordering/print', authQuery(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;const categoryRows=await q('SELECT name,sort_order FROM ordering_categories WHERE store_id=? AND enabled=1 ORDER BY sort_order,id',[store.id]);const categoryOrder=new Map(categoryRows.map((x,i)=>[String(x.name),Number(x.sort_order??i)]));const dates=String(req.query.dates||'').split(',').map(x=>x.trim()).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x));if(!dates.length)return res.status(400).send('请选择打印日期');const escHtml=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const orders=await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND o.order_date IN ('+dates.map(()=>'?').join(',')+') ORDER BY o.order_date',[store.id,...dates]);const orderByDate=new Map(orders.map(x=>[String(x.order_date).slice(0,10),x]));const orderIds=orders.map(x=>x.id);const items=orderIds.length?await q('SELECT * FROM daily_order_items WHERE order_id IN ('+orderIds.map(()=>'?').join(',')+') ORDER BY category_name,sort_order,id',orderIds):[];const itemByOrder=new Map();for(const item of items){if(!itemByOrder.has(item.order_id))itemByOrder.set(item.order_id,[]);itemByOrder.get(item.order_id).push(item)}const groups=new Map();for(const date of dates){const order=orderByDate.get(date);for(const item of (order?itemByOrder.get(order.id)||[]:[])){const key=String(item.category_name||'其他')+'\\u0000'+String(item.sku||item.product_name);if(!groups.has(key))groups.set(key,{category:item.category_name||'其他',sku:item.sku||'',name:item.product_name||'',unit:item.unit||'',prices:[],qty:{}});const row=groups.get(key);row.qty[date]=(row.qty[date]||0)+Number(item.quantity||0);row.prices.push(Number(item.unit_price||0))}}const categories={};for(const row of groups.values())(categories[row.category]??=[]).push(row);const palette=['#7657d9','#0f8b8d','#d26a2e','#d34f73','#4b70c8','#6d8b34','#9b59b6','#b8871c'];const dateWidth=dates.length>8?58:72;const weekNames=['日','一','二','三','四','五','六'];const dateLabel=d=>`${d.slice(5)} 周${weekNames[new Date(d+'T00:00:00').getDay()]}`;const colHead=dates.map(d=>`<th class="date">${escHtml(dateLabel(d))}<small>${orderByDate.has(d)?(orderByDate.get(d).status==='submitted'?'已提交':'草稿'):'无报货'}</small></th>`).join('');const tables=Object.entries(categories).sort(([a],[b])=>(categoryOrder.get(a)??9999)-(categoryOrder.get(b)??9999)||a.localeCompare(b,'zh-CN')).map(([category,list],catIndex)=>`<section class="category cat-${catIndex%palette.length}"><h2 style="border-left-color:${palette[catIndex%palette.length]};background:#f3efff"><i style="background:${palette[catIndex%palette.length]}"></i>${escHtml(category)}<span>${list.length} 个产品</span></h2><table><thead><tr><th class="product">产品 / SKU</th><th class="unit">单位</th>${colHead}<th>合计</th></tr></thead><tbody>${list.sort((a,b)=>String(a.name).localeCompare(String(b.name),'zh-CN')).map(row=>{const total=dates.reduce((n,d)=>n+Number(row.qty[d]||0),0);return `<tr><td class="product"><b>${escHtml(row.name)}</b><small>${escHtml(row.sku)} · ¥${(row.prices[0]||0).toFixed(2)}</small></td><td>${escHtml(row.unit)}</td>${dates.map(d=>`<td class="date qty">${row.qty[d]?row.qty[d]:''}</td>`).join('')}<td class="qty total">${total||''}</td></tr>`}).join('')}</tbody></table></section>`).join('');const summary=dates.map(d=>{const o=orderByDate.get(d);return `<span><b>${escHtml(dateLabel(d))}</b> ${o?`¥${Number(o.total_amount||0).toFixed(0)}`:'—'}</span>`}).join('');res.type('html').send(`<!doctype html><meta charset="utf-8"><title>${escHtml(store.name)} 多日期后厨出货表</title><style>@page{size:A4 landscape;margin:6mm}*{box-sizing:border-box}body{font-family:Arial,'Microsoft YaHei',sans-serif;margin:0;color:#17191d;font-size:9px;line-height:1.3}h1{font-size:18px;margin:0 0 2px;letter-spacing:.02em}header{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:1px solid #222;padding-bottom:4px;margin-bottom:4px}header p{margin:0;color:#555;font-size:7px}.summary{display:flex;gap:14px;flex-wrap:wrap;margin:4px 0 7px;color:#444;font-size:9px}.summary span{white-space:nowrap}.print-sheet{width:1123px;min-height:794px;padding:20px 24px;background:#fff}.toolbar{display:flex;gap:8px;margin-top:10px}.toolbar button{border:1px solid #7657d9;background:#7657d9;color:#fff;border-radius:6px;padding:7px 12px;cursor:pointer}.toolbar button:first-child{background:#fff;color:#333;border-color:#999}.category{margin:0 0 5px;break-inside:avoid}.category h2{font-size:12px;margin:3px 0 2px;padding:2px 4px;background:#f3efff;border-left:4px solid #7657d9;color:#202127}.category h2 i{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:4px}.category h2 span{font-weight:400;color:#666;margin-left:8px;font-size:9px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{border:1px solid #999;padding:4px 5px;text-align:center;height:23px;overflow:hidden;white-space:nowrap}th{background:#f2f0f7;font-weight:700}th small{display:block;font-size:7px;font-weight:400;color:#666}.product{width:300px;text-align:left}.unit{width:48px}.date{width:${dateWidth}px;min-width:${dateWidth}px}.product b,.product small{display:block;overflow:hidden;text-overflow:ellipsis}.product small{font-size:7px;color:#666}.qty{font-size:11px;font-weight:700}.total{background:#faf7ff}.empty{padding:12px;border:1px solid #bbb;text-align:center;color:#666}@media print{button{display:none}.print-sheet{width:auto;min-height:0;padding:0}.category{break-inside:avoid}body{print-color-adjust:exact;-webkit-print-color-adjust:exact}}button{margin-top:10px;padding:6px 12px}</style><style>.print-sheet{width:1123px;min-height:794px;padding:24px 28px;background:#fff}.toolbar{display:flex;gap:8px;margin-top:10px}.toolbar button{border:1px solid #7657d9;background:#7657d9;color:#fff;border-radius:6px;padding:7px 12px;cursor:pointer}.toolbar button:first-child{background:#fff;color:#333;border-color:#999}@media print{button{display:none}.print-sheet{width:auto;min-height:0;padding:0}}</style><script src="/vendor/html2canvas.min.js"></script><div class="print-sheet"><header><div><h1>${escHtml(store.name)} · 多日期后厨出货表</h1><p>产品按分类汇总；横向日期列用于快速核对不同日期出货量</p></div><p>打印日期：${escHtml(dates.join('、'))}</p></header><div class="summary">${summary}</div>${tables||'<div class="empty">所选日期没有报货明细</div>'}</div><div class="toolbar"><button onclick="window.print()">打印</button><button id="saveImage" onclick="saveAsImage(this)">保存为 A4 图片</button><button onclick="exportPdf()">导出 PDF</button><button onclick="exportTable()">导出 Excel 表格</button></div><script>async function saveAsImage(button){if(!window.html2canvas)return alert("图片导出组件正在加载，请稍后再试");button.disabled=true;button.textContent="正在生成图片…";try{const sheet=document.querySelector(".print-sheet");const w=sheet.offsetWidth||1123,h=sheet.offsetHeight||800;const scale=Math.min(1,Math.sqrt(4000000/(w*h)));const canvas=await html2canvas(sheet,{scale:scale,backgroundColor:"#fff",useCORS:true,logging:false,windowWidth:1123});const blob=await new Promise((resolve,reject)=>canvas.toBlob(x=>x?resolve(x):reject(new Error("image")),"image/jpeg",0.9));const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="oneira-orders-${dates[0]}-${dates[dates.length-1]}.jpg";document.body.appendChild(a);a.click();a.remove();let link=document.getElementById("openImageLink");if(!link){link=document.createElement("a");link.id="openImageLink";link.target="_blank";link.rel="noopener";link.textContent="在新窗口打开图片（可长按保存）";link.style.cssText="color:#7657d9;font-size:12px;line-height:32px;margin-left:4px";button.parentNode.appendChild(link)}link.href=url;window.addEventListener("beforeunload",function(){URL.revokeObjectURL(url)});setTimeout(()=>URL.revokeObjectURL(url),300000)}catch(e){alert("图片生成失败，请重试")}finally{button.disabled=false;button.textContent="保存为 A4 图片"}}function exportTable(){window.location.href="/api/ordering/print.xlsx?storeId=${store.id}&dates=${encodeURIComponent(dates.join(","))}&token="+encodeURIComponent(localStorage.token||"")}function exportPdf(){window.location.href="/api/ordering/print.pdf?storeId=${store.id}&dates=${encodeURIComponent(dates.join(","))}&token="+encodeURIComponent(localStorage.token||"")}</script>`)});
app.get('/api/ordering/print.pdf', authQuery(['store','ops','admin']), async (req,res)=>{
  const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;
  const dates=String(req.query.dates||'').split(',').map(x=>x.trim()).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x));
  if(!dates.length)return res.status(400).send('请选择打印日期');
  try{
    const data=await fetchMultiDateOrderData(store,dates);
    const buf=await buildOrdersPdfBuffer(multiDatePdfModel(store,dates,data));
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition',`attachment; filename="oneira-orders-${dates[0]}-${dates[dates.length-1]}.pdf"`);
    res.send(buf);
  }catch(e){ console.error('print.pdf failed', e); res.status(500).send('PDF 生成失败：'+(e && e.message ? e.message : '未知错误')); }
});
app.get('/api/ordering/print.xlsx', authQuery(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;const dates=String(req.query.dates||'').split(',').map(x=>x.trim()).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x));if(!dates.length)return res.status(400).send('请选择导出日期');const categoryRows=await q('SELECT name,sort_order FROM ordering_categories WHERE store_id=? AND enabled=1 ORDER BY sort_order,id',[store.id]);const categoryOrder=new Map(categoryRows.map((x,i)=>[String(x.name),Number(x.sort_order??i)]));const orders=await q('SELECT * FROM daily_orders WHERE store_id=? AND order_date IN ('+dates.map(()=>'?').join(',')+') ORDER BY order_date',[store.id,...dates]);const orderByDate=new Map(orders.map(x=>[String(x.order_date).slice(0,10),x]));const ids=orders.map(x=>x.id);const items=ids.length?await q('SELECT * FROM daily_order_items WHERE order_id IN ('+ids.map(()=>'?').join(',')+') ORDER BY category_name,sort_order,id',ids):[];const rowsByKey=new Map();for(const item of items){const date=String(orders.find(o=>Number(o.id)===Number(item.order_id))?.order_date||'').slice(0,10);const key=String(item.category_name||'其他')+'\u0000'+String(item.sku||item.product_name);if(!rowsByKey.has(key))rowsByKey.set(key,{category:item.category_name||'其他',name:item.product_name||'',sku:item.sku||'',unit:item.unit||'',price:Number(item.unit_price||0),qty:{}});const row=rowsByKey.get(key);row.qty[date]=(row.qty[date]||0)+Number(item.quantity||0)}const weekNames=['日','一','二','三','四','五','六'];const labels=dates.map(d=>`${d} 周${weekNames[new Date(d+'T00:00:00').getDay()]}`);const output=[['ONEIRA 梦面包 · '+store.name+' · 多日期报货表'],['导出日期',...labels],[],['分类','产品','SKU','单位','单价',...labels,'合计数量']];const grouped={};for(const row of rowsByKey.values())(grouped[row.category]??=[]).push(row);for(const [category,list] of Object.entries(grouped).sort(([a],[b])=>(categoryOrder.get(a)??9999)-(categoryOrder.get(b)??9999)||a.localeCompare(b,'zh-CN'))){for(const row of list.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))){const total=dates.reduce((n,d)=>n+Number(row.qty[d]||0),0);output.push([category,row.name,row.sku,row.unit,row.price,...dates.map(d=>row.qty[d]||0),total])}}const ws=XLSX.utils.aoa_to_sheet(output);ws['!merges']=[{s:{r:0,c:0},e:{r:0,c:Math.max(5,output[3].length-1)}}];ws['!cols']=[{wch:14},{wch:24},{wch:16},{wch:8},{wch:10},...dates.map(()=>({wch:15})),{wch:12}];const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'多日期报货');const buffer=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition',`attachment; filename="oneira-orders-${dates[0]}-${dates[dates.length-1]}.xlsx"`);res.send(buffer)});
app.get('/api/ordering/orders/:date/print', authQuery(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;const weekNames=['日','一','二','三','四','五','六'];const dateWithWeek=`${req.params.date} 周${weekNames[new Date(req.params.date+'T00:00:00').getDay()]}`;const rows=await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND o.order_date=?',[store.id,req.params.date]);if(!rows.length)return res.status(404).send('报货单不存在');const items=await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id',[rows[0].id]);const groups={};for(const x of items)(groups[x.category_name]??=[]).push(x);const escHtml=x=>String(x??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c]));let body=Object.entries(groups).map(([cat,list])=>`<h2>${escHtml(cat)}</h2><table><tr><th>SKU</th><th>产品</th><th>单位</th><th>数量</th><th>金额</th></tr>${list.map(x=>`<tr><td>${escHtml(x.sku)}</td><td>${escHtml(x.product_name)}</td><td>${escHtml(x.unit)}</td><td>${x.quantity}</td><td>¥${Number(x.amount).toFixed(2)}</td></tr>`).join('')}</table>`).join('');res.type('html').send(`<!doctype html><meta charset=\"utf-8\"><title>${escHtml(store.name)} ${dateWithWeek} 报货单</title><style>body{font-family:Arial,'Microsoft YaHei',sans-serif;margin:28px;color:#17191d}h1{margin-bottom:4px}h2{margin:24px 0 8px;border-bottom:2px solid #7657d9;padding-bottom:5px}table{width:100%;border-collapse:collapse;margin-bottom:14px}th,td{padding:8px;border:1px solid #d9d7e5;text-align:left}th{background:#ebe5ff}@media print{button{display:none}}</style><script src="/vendor/html2canvas.min.js"></script><div class="print-sheet"><h1>${escHtml(store.name)} · ${escHtml(dateWithWeek)} 报货单</h1><p>状态：${rows[0].status==='submitted'?'已提交':'草稿'}　总数量：${rows[0].total_quantity}　报货总金额：¥${Number(rows[0].total_amount).toFixed(2)}</p>${body}</div><div class="toolbar"><button onclick="window.print()">打印</button><button onclick="saveAsImage(this)">保存为 A4 图片</button><button onclick="exportPdf()">导出 PDF</button></div><script>async function saveAsImage(button){if(!window.html2canvas)return alert("图片导出组件正在加载，请稍后再试");button.disabled=true;button.textContent="正在生成图片…";try{const sheet=document.querySelector(".print-sheet");const w=sheet.offsetWidth||1123,h=sheet.offsetHeight||800;const scale=Math.min(1,Math.sqrt(4000000/(w*h)));const canvas=await html2canvas(sheet,{scale:scale,backgroundColor:"#fff",useCORS:true,logging:false,windowWidth:1123});const blob=await new Promise((resolve,reject)=>canvas.toBlob(x=>x?resolve(x):reject(new Error("image")),"image/jpeg",0.9));const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="oneira-order-${req.params.date}.jpg";document.body.appendChild(a);a.click();a.remove();let link=document.getElementById("openImageLink");if(!link){link=document.createElement("a");link.id="openImageLink";link.target="_blank";link.rel="noopener";link.textContent="在新窗口打开图片（可长按保存）";link.style.cssText="color:#7657d9;font-size:12px;line-height:32px;margin-left:4px";button.parentNode.appendChild(link)}link.href=url;window.addEventListener("beforeunload",function(){URL.revokeObjectURL(url)});setTimeout(()=>URL.revokeObjectURL(url),300000)}catch(e){alert("图片生成失败，请重试")}finally{button.disabled=false;button.textContent="保存为 A4 图片"}}function exportPdf(){window.location.href="/api/ordering/orders/${req.params.date}/print.pdf?storeId=${store.id}&token="+encodeURIComponent(localStorage.token||"")}</script>`);});
app.get('/api/ordering/orders/:date/print.pdf', authQuery(['store','ops','admin']), async (req,res)=>{
  const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;
  try{
    const data=await fetchSingleDateOrderData(store,req.params.date);
    if(!data)return res.status(404).send('报货单不存在');
    const buf=await buildOrdersPdfBuffer(singleDatePdfModel(store,req.params.date,data));
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition',`attachment; filename="oneira-order-${req.params.date}.pdf"`);
    res.send(buf);
  }catch(e){ console.error('print.pdf failed', e); res.status(500).send('PDF 生成失败：'+(e && e.message ? e.message : '未知错误')); }
});
app.get('/api/ordering/orders/:date', auth(['store','ops','admin']), async (req,res)=>{const store=await requireOrderStore(req,res,req.query.storeId);if(!store)return;const rows=await q('SELECT o.*,s.name AS store_name FROM daily_orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND o.order_date=?',[store.id,req.params.date]);if(!rows.length)return res.json({order:null,items:[]});res.json({order:rows[0],items:await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id',[rows[0].id])});});
app.put('/api/ordering/orders/:date', auth(['store','ops','admin']), async (req,res)=>{
  const store=await requireOrderStore(req,res,req.body.storeId); if(!store)return;
  const date=req.params.date;
  const existingRow=(await q('SELECT * FROM daily_orders WHERE store_id=? AND order_date=?',[store.id,date]))[0]||null;
  const existingItems=existingRow?await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id',[existingRow.id]):[];
  const oldByProduct=new Map(existingItems.map(x=>[Number(x.product_id),x]));
  const products=await q("SELECT p.*,COALESCE(c.name,'其他') AS category_name FROM ordering_products p LEFT JOIN ordering_categories c ON c.id=p.category_id WHERE p.store_id=? AND p.enabled=1",[store.id]);
  const incoming=Array.isArray(req.body.items)?req.body.items:[], byId=new Map(incoming.map(x=>[Number(x.productId),Number(x.quantity||0)]));
  const target=Number(req.body.targetValue||0), status=req.body.status==='submitted'?'submitted':'draft';
  let totalQty=0,totalAmount=0; const items=[], currentIds=new Set();
  for(const p of products){
    currentIds.add(Number(p.id)); const quantity=Number(byId.get(Number(p.id))||0);
    if(!Number.isFinite(quantity)||quantity<0)return res.status(400).json({error:'产品数量必须是非负数字'});
    if(quantity<=0)continue;
    const old=oldByProduct.get(Number(p.id));
    const snapshot=old||{sku:p.sku,product_name:p.name,category_name:p.category_name,unit:p.unit,unit_price:p.unit_price,sort_order:p.sort_order};
    const unitPrice=Number(snapshot.unit_price||0), amount=quantity*unitPrice; totalQty+=quantity; totalAmount+=amount;
    items.push([p.id,snapshot.sku,snapshot.product_name,snapshot.category_name,snapshot.unit,snapshot.unit_price,quantity,amount,snapshot.sort_order]);
  }
  for(const old of existingItems){
    if(currentIds.has(Number(old.product_id))||Number(old.quantity||0)<=0)continue;
    totalQty+=Number(old.quantity||0); totalAmount+=Number(old.amount||0);
    items.push([old.product_id,old.sku,old.product_name,old.category_name,old.unit,old.unit_price,old.quantity,old.amount,old.sort_order]);
  }
  let orderId;
  try {
    orderId=await inTransaction(async({q:tq,exec})=>{
      const locked=(await tq('SELECT id FROM daily_orders WHERE store_id=? AND order_date=? FOR UPDATE',[store.id,date]))[0]; let id;
      if(locked){id=locked.id;await exec("UPDATE daily_orders SET target_value=?,status=?,total_quantity=?,total_amount=?,submitted_by=?,submitted_by_name=?,submitted_at=IF(?='submitted',NOW(),submitted_at) WHERE id=?",[target,status,totalQty,totalAmount,req.user.id||null,req.user.name,status,id]);await exec('DELETE FROM daily_order_items WHERE order_id=?',[id]);}
      else{id=(await exec("INSERT INTO daily_orders(store_id,order_date,target_value,status,total_quantity,total_amount,created_by,submitted_by,submitted_by_name,submitted_at) VALUES(?,?,?,?,?,?,?,?,?,IF(?='submitted',NOW(),NULL))",[store.id,date,target,status,totalQty,totalAmount,req.user.id||null,req.user.id||null,req.user.name,status])).insertId;}
      for(const item of items)await exec('INSERT INTO daily_order_items(order_id,product_id,sku,product_name,category_name,unit,unit_price,quantity,amount,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?)',[id,...item]); return {id,updated:!!locked};
    });
  } catch(e){return res.status(400).json({error:'报货保存失败，未保存任何修改'});}
  try { await log(req,orderId.updated?'update':'create','daily_orders',orderId.id,{storeId:store.id,date,status,totalQty,totalAmount}); } catch(e){ console.error('order audit log failed',e); }
  changed(); res.json({order:(await q('SELECT * FROM daily_orders WHERE id=?',[orderId.id]))[0],items:await q('SELECT * FROM daily_order_items WHERE order_id=? ORDER BY category_name,sort_order,id',[orderId.id])});
});
app.delete('/api/ordering/orders/:date', auth(['store','ops','admin']), verifyActionPassword, async (req,res)=>{const store=await requireOrderStore(req,res,req.body?.storeId||req.query.storeId);if(!store)return;const rows=await q('SELECT id FROM daily_orders WHERE store_id=? AND order_date=?',[store.id,req.params.date]);if(!rows.length)return res.status(404).json({error:'报货单不存在'});await execSql('DELETE FROM daily_orders WHERE id=?',[rows[0].id]);await log(req,'delete','daily_orders',rows[0].id,{storeId:store.id,date:req.params.date});changed();res.json({ok:true});});

app.get('/api/audit', auth(['admin']), async (req, res) => { res.set('Cache-Control', 'no-store'); const limit=Math.min(Math.max(Number(req.query.limit||5000),1),5000); res.json(await q(`SELECT a.*,u.name AS user_name FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT ${limit}`)); });
async function removeAuditLogs(req,res){ const ids=Array.isArray(req.body?.ids)?[...new Set(req.body.ids.map(Number).filter(Number.isInteger))].slice(0,5000):[]; const before=String(req.body?.before||'').trim(); let deleted=0; if(ids.length){ const result=await execSql(`DELETE FROM audit_logs WHERE id IN (${ids.map(()=>'?').join(',')})`,ids); deleted=result.affectedRows||0; } else if(/^\d{4}-\d{2}-\d{2}$/.test(before)){ const result=await execSql('DELETE FROM audit_logs WHERE created_at < ?', [before+' 00:00:00']); deleted=result.affectedRows||0; } else return res.status(400).json({error:'请选择要删除的日志或指定日期'}); res.json({ok:true,deleted}); }
app.delete('/api/audit', auth(['admin']), verifyActionPassword, removeAuditLogs);
// POST aliases are intentional: some embedded mobile webviews/proxies strip DELETE request bodies.
app.post('/api/audit/bulk-delete', auth(['admin']), verifyActionPassword, removeAuditLogs);
app.post('/api/audit/cleanup', auth(['admin']), verifyActionPassword, removeAuditLogs);
app.get('/api/export/ordering.csv', async (req,res)=>{let identity;try{identity=jwt.verify(req.query.token||'',secret());if(!['store','ops','admin'].includes(identity.role))throw new Error('forbidden')}catch{return res.status(401).json({error:'登录已失效'})}const month=String(req.query.month||currentMonth());const sid=identity.role==='store'?Number(identity.storeId):Number(req.query.storeId||0);if(!sid)return res.status(400).json({error:'缺少门店'});const rows=await q('SELECT o.order_date,s.name AS store_name,o.status,i.sku,i.product_name,i.category_name,i.unit,i.quantity,i.unit_price,i.amount FROM daily_orders o JOIN stores s ON s.id=o.store_id JOIN daily_order_items i ON i.order_id=o.id WHERE o.store_id=? AND DATE_FORMAT(o.order_date,\'%Y-%m\')=? ORDER BY o.order_date,i.category_name,i.sort_order',[sid,month]);const lines=['日期,门店,状态,分类,SKU,产品,单位,数量,单价,金额'];for(const r of rows)lines.push([r.order_date,r.store_name,r.status==='submitted'?'已提交':'草稿',r.category_name,r.sku,r.product_name,r.unit,r.quantity,r.unit_price,r.amount].map(x=>'\"'+String(x??'').replaceAll('\"','\"\"')+'\"').join(','));res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename=\"oneira-ordering-${month}.csv\"`);res.send('\ufeff'+lines.join('\n'));});
app.get('/api/export/ops-pack.csv', async (req,res) => { let identity; try { identity=jwt.verify(req.query.token||'',secret()); if(!['store','ops','admin'].includes(identity.role)) throw new Error('forbidden'); } catch { return res.status(401).json({error:'登录已失效'}); } const month=String(req.query.month||currentMonth()); const from=String(req.query.from||`${month}-01`),to=String(req.query.to||`${month}-${new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate()}`); const storeClause=identity.role==='store'?' AND r.store_id=?':''; const reportParams=identity.role==='store'?[from,to,identity.storeId]:[from,to]; const issueParams=identity.role==='store'?[from+' 00:00:00',to+' 23:59:59',identity.storeId]:[from+' 00:00:00',to+' 23:59:59']; const reports=await q("SELECT r.report_date,s.name AS store_name,r.payload,COALESCE(r.submitted_by_name,u.name) AS submitter_name FROM daily_reports r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.submitted_by WHERE r.report_date BETWEEN ? AND ?"+storeClause+" ORDER BY r.report_date,s.id",reportParams); const issues=await q("SELECT i.created_at,s.name AS store_name,i.type,i.status,i.content FROM issues i JOIN stores s ON s.id=i.store_id WHERE i.created_at BETWEEN ? AND ?"+(identity.role==='store'?' AND i.store_id=?':''),issueParams); const lines=['ONEIRA 运营报表包,'+from+' 至 '+to,'','日报汇总','日期,门店,实收金额,试吃率,报损率,提交人']; for(const r of reports){const p=json(r.payload);lines.push([r.report_date,r.store_name,p.received??'',p.trialRatio??'',p.wasteRatio??'',r.submitter_name||''].map(x=>'"'+String(x??'').replaceAll('"','""')+'"').join(','))} lines.push('','反馈闭环','创建时间,门店,类型,状态,内容'); for(const i of issues)lines.push([i.created_at,i.store_name,i.type,i.status,i.content].map(x=>'"'+String(x??'').replaceAll('"','""')+'"').join(','));res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="oneira-ops-pack-${from}-${to}.csv"`);res.send('﻿'+lines.join('\n')); });
app.get('/api/export/reports.csv', async (req, res) => { let identity; try { identity = jwt.verify(req.query.token || '', secret()); if (!['store','ops', 'admin'].includes(identity.role)) throw new Error('forbidden'); } catch { return res.status(401).json({ error: '登录已失效' }); } const month = req.query.month || currentMonth(); const storeClause=identity.role==='store'?' AND r.store_id=?':''; const rows = await q("SELECT r.report_date,s.name AS store_name,r.payload,COALESCE(r.submitted_by_name,u.name) AS submitter_name FROM daily_reports r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.submitted_by WHERE DATE_FORMAT(r.report_date,'%Y-%m')=?"+storeClause+" ORDER BY r.report_date,s.id", identity.role==='store'?[month,identity.storeId]:[month]); const lines = ['日期,门店,总营业额,优惠折扣,实收金额,平台收入,会员卡消费,会员卡充值,现金,到店微信支付宝云闪付,试吃数量,报损数量,试吃金额,试吃占比,报损金额,报损占比,会员实体卡余量,提交人']; for (const r of rows) { const p = json(r.payload); lines.push([r.report_date, r.store_name, p.totalRevenue ?? p.revenue ?? '', p.discounts ?? '', p.received ?? '', p.platformTotal ?? '', p.memberCardConsumption ?? '', p.memberCardRecharge ?? '', p.cash ?? '', p.onsiteDigital ?? '', p.trialCount ?? '', p.wasteCount ?? '', p.trialAmount ?? '', p.trialRatio ?? '', p.wasteAmount ?? '', p.wasteRatio ?? '', p.physicalCardBalance ?? '', r.submitter_name || ''].map(x => '"' + String(x).replaceAll('"', '""') + '"').join(',')); } res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="oneira-reports-${month}.csv"`); res.send('\ufeff' + lines.join('\n')); });
/* V5.3.13 · 导出损益表 CSV：复用 getPLData（与 /api/pl 同一取数逻辑）；店长只能导自己门店 */
app.get('/api/export/pl.csv', async (req, res) => { let identity; try { identity = jwt.verify(req.query.token || '', secret()); if (!['store','ops', 'admin'].includes(identity.role)) throw new Error('forbidden'); } catch { return res.status(401).json({ error: '登录已失效' }); } const month = validMonth(req.query.month) || currentMonth(); let storeId; if (identity.role === 'store') storeId = Number(identity.storeId); else { storeId = Number(req.query.storeId); if (!Number.isInteger(storeId) || storeId <= 0) return res.status(400).json({ error: '请选择门店' }); } const store = (await q("SELECT id, name FROM stores WHERE id=? AND status='active'", [storeId]))[0]; if (!store) return res.status(404).json({ error: '门店不存在或已停用' });
  /* V5.3.18 · 区间版导出：from&to 同时给出时优先（与 month 二选一）；汇总行金额取 getPLRangeData 的 summary（buildPL 形状，可直接喂 plCsvRows） */
  const fromQ = String(req.query.from || ''), toQ = String(req.query.to || '');
  const csvCell = v => '"' + String(v).replaceAll('"', '""') + '"';
  if (/^\d{4}-\d{2}-\d{2}$/.test(fromQ) && /^\d{4}-\d{2}-\d{2}$/.test(toQ)) {
    if (fromQ > toQ) return res.status(400).json({ error: '开始日期不能晚于结束日期' });
    let range;
    try { range = await getPLRangeData(storeId, fromQ, toQ, identity.role); }
    catch (e) { return res.status(400).json({ error: e.message || '时间段不合法' }); }
    const rangeMonths = [...new Set(range.days.map(d => d.date.slice(0, 7)))];
    const enteredCount = rangeMonths.length ? Number((await q(`SELECT COUNT(*) AS count FROM monthly_costs WHERE store_id=? AND \`month\` IN (${rangeMonths.map(() => '?').join(',')})`, [storeId, ...rangeMonths]))[0]?.count || 0) : 0;
    const lines = [`门店,${store.name}`, `时间段,${range.from} 至 ${range.to}`, `日报天数,${range.summary.reportDays}`, `费用录入状态,${enteredCount ? '已录入' : '未录入'}`, '', '项目,金额（元）'];
    for (const [label, amount] of plCsvRows(range.summary)) lines.push(csvCell(label) + ',' + amount);
    const asciiName = `oneira-pl-${range.from}-${range.to}.csv`;
    const utf8Name = encodeURIComponent(`oneira-pl-${store.name}-${range.from}-${range.to}.csv`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`);
    return res.send('\ufeff' + lines.join('\n'));
  }
  const data = await getPLData(storeId, month); const lines = [`门店,${store.name}`, `月份,${month}`, `日报天数,${data.reportDays}`, `费用录入状态,${data.costsEntered ? '已录入' : '未录入（成本按 0 计算）'}`, '', '项目,金额（元）']; for (const [label, amount] of plCsvRows(data)) lines.push(csvCell(label) + ',' + amount); const asciiName = `oneira-pl-${month}.csv`; const utf8Name = encodeURIComponent(`oneira-pl-${store.name}-${month}.csv`); res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`); res.send('\ufeff' + lines.join('\n')); });
/* V5.3.13 · 下载费用模板 xlsx：19 项两列，金额预填当前已保存值（无则 0） */
app.get('/api/export/monthly-costs-template.xlsx', async (req, res) => { let identity; try { identity = jwt.verify(req.query.token || '', secret()); if (!['ops','admin'].includes(identity.role)) throw new Error('forbidden'); } catch { return res.status(401).json({ error: '登录已失效' }); } const month = validMonth(req.query.month) || currentMonth(); const storeId = Number(req.query.storeId); if (!Number.isInteger(storeId) || storeId <= 0) return res.status(400).json({ error: '请选择门店' }); const row = (await q('SELECT * FROM monthly_costs WHERE store_id=? AND `month`=?', [storeId, month]))[0]; const costs = {}; for (const f of PL_COST_FIELDS) costs[f] = Number(row?.[f] || 0); const buf = XLSX.write(buildCostTemplateWorkbook(costs), { type: 'buffer', bookType: 'xlsx' }); const storeRow = (await q('SELECT name FROM stores WHERE id=?', [storeId]))[0]; const asciiName = `oneira-monthly-costs-${month}.xlsx`; const utf8Name = encodeURIComponent(`oneira-费用模板-${storeRow?.name || ''}-${month}.xlsx`); res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`); res.send(buf); });

/* V5.3.26 · 管理员一键导出全部数据：一个 .xlsx，每种业务数据一张中文表；登录口令、密码哈希、
   AI Key 与原始 JSON 不导出；系统表不导出。导出动作记一条审计日志。
   V5.3.46 · 闪退修：路由改 authQuery（走 location.href + ?token= 原生导航下载，文件不再进页面内存）；
   大文件跳过 styleXlsxBuffer 的整包解压重压（两份全量内存拷贝），只在 buffer 小于 8MB 时做表头样式与冻结首行。 */
app.get('/api/export/all.xlsx', authQuery(['admin']), async (req, res) => {
  try {
    const todayStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const [stores, users, fields, reports, costs, staff, hours, forecasts, goals, tasks, reviews, annotations, issues, categories, products, orders, orderItems, goalVersions, exceptions, ranking, imports, audit] = await Promise.all([
      q(`SELECT id, name, address, city, lat, lng, manager_name, status, created_at FROM stores ORDER BY id`),
      q(`SELECT u.id, u.name, u.store_id, u.role, u.created_at, s.name AS store_name FROM users u LEFT JOIN stores s ON s.id=u.store_id ORDER BY FIELD(u.role,'admin','ops','store'), u.name`),
      q(`SELECT * FROM report_fields ORDER BY sort_order, id`),
      q(`SELECT r.*, s.name AS store_name, COALESCE(r.submitted_by_name, u.name) AS submitter_name FROM daily_reports r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.submitted_by ORDER BY s.name, r.report_date`),
      q(`SELECT c.*, s.name AS store_name, u.name AS creator_name FROM monthly_costs c JOIN stores s ON s.id=c.store_id LEFT JOIN users u ON u.id=c.created_by ORDER BY s.name, c.month`),
      q(`SELECT st.*, s.name AS store_name FROM staff st LEFT JOIN stores s ON s.id=st.store_id ORDER BY COALESCE(s.name,'总部'), st.group, st.name`),
      q(`SELECT w.*, st.name AS staff_name, st.group AS staff_group, s.name AS store_name FROM work_hours w JOIN staff st ON st.id=w.staff_id LEFT JOIN stores s ON s.id=st.store_id ORDER BY COALESCE(s.name,'总部'), st.name, w.work_date`),
      q(`SELECT f.*, s.name AS store_name FROM pl_forecasts f JOIN stores s ON s.id=f.store_id ORDER BY s.name, f.month, f.field`),
      q(`SELECT g.*, s.name AS store_name, u.name AS creator_name FROM monthly_goals g JOIN stores s ON s.id=g.store_id LEFT JOIN users u ON u.id=g.created_by ORDER BY s.name, g.month`),
      q(`SELECT t.*, s.name AS store_name FROM tasks t JOIN stores s ON s.id=t.store_id ORDER BY s.name, t.task_date`),
      q(`SELECT r.*, s.name AS store_name, u.name AS author_name FROM period_reviews r JOIN stores s ON s.id=r.store_id LEFT JOIN users u ON u.id=r.author_id ORDER BY s.name, r.period_type, r.period_key`),
      q(`SELECT a.*, s.name AS store_name, u.name AS author_name FROM calendar_annotations a JOIN stores s ON s.id=a.store_id LEFT JOIN users u ON u.id=a.author_id ORDER BY s.name, a.annotation_date`),
      q(`SELECT i.*, s.name AS store_name, u.name AS handler_name FROM issues i JOIN stores s ON s.id=i.store_id LEFT JOIN users u ON u.id=i.handler_id ORDER BY s.name, i.created_at DESC`),
      q(`SELECT c.*, s.name AS store_name FROM ordering_categories c JOIN stores s ON s.id=c.store_id ORDER BY s.name, c.sort_order`),
      q(`SELECT p.*, s.name AS store_name, c.name AS category_name FROM ordering_products p JOIN stores s ON s.id=p.store_id LEFT JOIN ordering_categories c ON c.id=p.category_id ORDER BY s.name, COALESCE(c.sort_order,9999), p.sort_order`),
      q(`SELECT o.*, s.name AS store_name, COALESCE(o.submitted_by_name, u.name) AS submitter_name FROM daily_orders o JOIN stores s ON s.id=o.store_id LEFT JOIN users u ON u.id=o.submitted_by ORDER BY o.order_date, s.name`),
      q(`SELECT i.*, o.order_date, s.name AS store_name FROM daily_order_items i JOIN daily_orders o ON o.id=i.order_id JOIN stores s ON s.id=o.store_id ORDER BY o.order_date, s.name, i.category_name, i.sort_order`),
      q(`SELECT v.*, s.name AS store_name, u.name AS changer_name FROM goal_versions v JOIN stores s ON s.id=v.store_id LEFT JOIN users u ON u.id=v.changed_by ORDER BY s.name, v.month, v.version`),
      q(`SELECT e.*, s.name AS store_name, u.name AS handler_name FROM operational_exceptions e JOIN stores s ON s.id=e.store_id LEFT JOIN users u ON u.id=e.handled_by ORDER BY s.name, e.exception_date DESC`),
      q(`SELECT * FROM ranking_metrics ORDER BY sort_order, id`),
      q(`SELECT i.id, i.store_id, i.source_name, i.row_count, i.imported_by, i.created_at, s.name AS store_name, u.name AS importer_name FROM ordering_imports i JOIN stores s ON s.id=i.store_id LEFT JOIN users u ON u.id=i.imported_by ORDER BY s.name, i.created_at DESC`),
      q(`SELECT a.id, a.user_id, a.action, a.entity, a.entity_id, a.created_at, u.name AS user_name FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 5000`),
    ]);
    const wb = buildAllDataWorkbook({ stores, users, fields, reports, costs, staff, hours, forecasts, goals, tasks, reviews, annotations, issues, categories, products, orders, orderItems, goalVersions, exceptions, ranking, imports, audit });
    const raw = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
    const buf = raw.length < 8 * 1024 * 1024 ? styleXlsxBuffer(raw) : raw;
    try { await log(req, 'export', 'all_data', 'all', { sheets: wb.SheetNames.length }); } catch {}
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const asciiName = `oneira-all-${todayStr}.xlsx`;
    const utf8Name = encodeURIComponent(`oneira-全部数据-${todayStr}.xlsx`);
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`);
    res.setHeader('Content-Length', String(buf.length));
    res.send(buf);
  } catch (e) { console.error('[export-all]', e); res.status(500).json({ error: '导出失败：' + (e.message || '请重试') }); }
});

/* V5.3.46 · JSON 备份导出：与 XLSX 导出同一批 22 张业务表，原始行值原样输出（id、时间戳、JSON 列
   的原始值都保留）；流式分块 res.write，不先拼一个巨型字符串；文件名 oneira-备份-YYYY-MM-DD.json。 */
app.get('/api/backup/export.json', authQuery(['admin']), async (req, res) => {
  try {
    const todayStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="oneira-backup-${todayStr}.json"; filename*=UTF-8''${encodeURIComponent(`oneira-备份-${todayStr}.json`)}`);
    res.write(`{"app":"oneira","version":${JSON.stringify(BACKUP_VERSION)},"exported_at":${JSON.stringify(new Date().toISOString())},"tables":{`);
    let first = true;
    for (const { table } of BACKUP_TABLES) {
      const rows = table === 'audit_logs'
        ? await q('SELECT * FROM `audit_logs` ORDER BY created_at DESC LIMIT 5000')
        : await q(`SELECT * FROM \`${table}\` ORDER BY id`);
      if (!first) res.write(',');
      first = false;
      res.write(JSON.stringify(table) + ':[');
      for (let i = 0; i < rows.length; i++) {
        if (i) res.write(',');
        res.write(JSON.stringify(sanitizeBackupRow(table, rows[i])));
      }
      res.write(']');
    }
    res.write('}}');
    res.end();
    try { await log(req, 'export', 'backup', 'all', { tables: BACKUP_TABLES.length }); } catch {}
  } catch (e) {
    console.error('[backup-export]', e);
    if (!res.headersSent) res.status(500).json({ error: '备份导出失败：' + (e.message || '请重试') });
    else { try { res.destroy(); } catch {} }
  }
});

/* V5.3.46 · JSON 备份导入：结构校验不过直接 400 并说明原因；一个事务内按父表在先逐表 upsert
   （INSERT ... ON DUPLICATE KEY UPDATE，按主键 id）；导入前在该事务连接上关外键检查、结束恢复为 1；
   只写白名单列，多余键丢弃；返回每张表新增/更新的行数并记一条审计日志。 */
app.post('/api/backup/import', auth(['admin']), verifyActionPassword, async (req, res) => {
  const v = validateBackupFile(req.body);
  if (!v.ok) return res.status(400).json({ error: '备份文件无效：' + v.error });
  const tables = v.tables;
  try {
    const counts = await inTransaction(async (tx) => {
      await tx.exec('SET FOREIGN_KEY_CHECKS=0');
      const out = {};
      try {
        for (const { table } of BACKUP_TABLES) {
          const rows = tables[table] || [];
          let inserted = 0, updated = 0;
          for (const row of rows) {
            const up = buildBackupUpsert(table, row);
            if (!up) { updated++; continue; }
            const r = await tx.exec(up.sql, up.params);
            if (r.affectedRows === 1) inserted++;
            else updated++;
          }
          out[table] = { inserted, updated };
        }
      } finally {
        try { await tx.exec('SET FOREIGN_KEY_CHECKS=1'); } catch {}
      }
      return out;
    });
    const totalInserted = Object.values(counts).reduce((a, c) => a + c.inserted, 0);
    const totalUpdated = Object.values(counts).reduce((a, c) => a + c.updated, 0);
    try { await log(req, 'import', 'backup', 'all', { tables: counts, version: req.body.version || '' }); } catch {}
    changed();
    res.json({ ok: true, tables: counts, totalInserted, totalUpdated });
  } catch (e) {
    console.error('[backup-import]', e);
    res.status(400).json({ error: '导入失败：' + (e.message || '请检查备份文件') });
  }
});

io.on('connection', socket => socket.emit('ready', { ok: true }));
app.use((req, res, next) => { if (req.method !== 'GET' || req.path.startsWith('/api/')) return next(); res.sendFile(path.join(__dirname, 'public', 'index.html')); });
/* V5.3.3 · 11 月天气补录：启动时一次性、异步执行，只补 weather_code 为空的 2026-11 月日报行；
   补录记当日最高温（temperature_2m_max），与提交时记的“当时”实况温度口径不同；单店 8 秒超时，失败跳过记日志，绝不阻塞启动。
   门店→坐标读门店表的 lat/lng（迁移 014）；奥莱店无坐标，暂用西安 [34.34,108.94]。 */
const WX_DESC={0:'晴',1:'多云',2:'多云',3:'阴',45:'雾',48:'雾',51:'毛毛雨',53:'毛毛雨',55:'毛毛雨',61:'雨',63:'雨',65:'雨',66:'冻雨',67:'冻雨',71:'雪',73:'雪',75:'雪',77:'雪',80:'阵雨',81:'阵雨',82:'阵雨',85:'阵雪',86:'阵雪',95:'雷阵雨'};
const SERVER_OULEI_GEO={lat:34.34,lng:108.94};
async function backfillNovemberWeather(){
  try{
    const rows=await q("SELECT id,store_id,DATE_FORMAT(report_date,'%Y-%m-%d') AS report_date FROM daily_reports WHERE report_date BETWEEN '2026-11-01' AND '2026-11-30' AND weather_code IS NULL ORDER BY store_id,report_date");
    if(!rows.length){console.log('[weather-backfill] 11 月日报均已有天气，无需补录');return}
    const stores=await q('SELECT id,name,city,lat,lng FROM stores');
    const byStore=new Map();
    for(const r of rows){if(!byStore.has(r.store_id))byStore.set(r.store_id,[]);byStore.get(r.store_id).push(r)}
    for(const [storeId,list] of byStore){
      const st=stores.find(x=>Number(x.id)===Number(storeId));
      const name=st?.name||('门店'+storeId);
      let g=(st&&st.lat&&st.lng)?{lat:Number(st.lat),lng:Number(st.lng)}:null;
      let note='';
      if(!g&&name.includes('奥莱')){g=SERVER_OULEI_GEO;note='奥莱店无坐标，暂用西安 [34.34,108.94]'}
      if(!g){console.log('[weather-backfill] 跳过 '+name+'：无坐标映射');continue}
      const ctl=new AbortController();
      const timer=setTimeout(()=>ctl.abort(),8000);
      try{
        const resp=await fetch('https://archive-api.open-meteo.com/v1/archive?latitude='+g.lat+'&longitude='+g.lng+'&start_date=2026-11-01&end_date=2026-11-30&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=Asia%2FShanghai',{signal:ctl.signal});
        if(!resp.ok)throw new Error('archive '+resp.status);
        const d=await resp.json();
        const times=d.daily?.time||[],codes=d.daily?.weather_code||[],maxs=d.daily?.temperature_2m_max||[];
        const byDate=new Map(times.map((t,i)=>[t,{code:codes[i],max:maxs[i]}]));
        let n=0;
        for(const r of list){const w=byDate.get(r.report_date);if(!w||w.code===undefined||w.code===null||!Number.isFinite(Number(w.max)))continue;const res=await execSql('UPDATE daily_reports SET weather_code=?,weather_temp=?,weather_desc=? WHERE id=? AND weather_code IS NULL',[Number(w.code),Number(w.max),WX_DESC[Number(w.code)]||'阴',r.id]);n+=res.affectedRows||0}
        console.log('[weather-backfill] '+name+' 补录 '+n+'/'+list.length+' 条'+(note?'（'+note+'）':''));
      }catch(e){console.log('[weather-backfill] '+name+' 补录失败，已跳过：'+(e&&e.message?e.message:e))}
      finally{clearTimeout(timer)}
    }
  }catch(e){console.log('[weather-backfill] 补录失败，不阻塞启动：'+(e&&e.message?e.message:e))}
}
async function boot() { await migrateAndSeed(); server.listen(PORT, '0.0.0.0', () => console.log(`ONEIRA Manus Space running on ${PORT}`)); backfillNovemberWeather(); }
boot().catch(error => { console.error(error); process.exit(1); });
