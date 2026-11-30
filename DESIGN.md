# ONEIRA OS Design System

## Discovery

ONEIRA 梦面包是面向店长、运营和管理员的移动优先运营 SaaS。它支持营业日报、经营分析、周月复盘、目标月历、报货、产品中心、反馈中心和系统管理。改造目标是降低重复操作成本，同时保持所有角色权限和数据链路不变。

**Positioning:** 连锁烘焙门店的轻量经营控制室，而不是传统 ERP 后台。

**Brand adjectives:** 精确、年轻、可靠、有温度。

**Aesthetic essence:** quiet / operational / tactile。

## Committed direction

采用“轻量运营 OS”方向：温润浅灰背景、纸面内容层、单一紫罗兰品牌色、少量语义色。液态玻璃只用于顶部状态、抽屉和弹窗等层级关系，不再让每一张卡片都产生厚重的玻璃贴图效果。

**Signature move:** “今日驾驶舱 + 任务轨道”。首页先给出一个关键经营数字，再用短任务轨道引导用户完成日报、报货和复盘；所有低频能力仍通过完整导航和移动底部菜单可达。

## Tokens

- Display: Manrope when available; Chinese fallback PingFang SC / system sans.
- Body: DM Sans when available; Chinese fallback PingFang SC / system sans.
- Type ratio: 1.2, with 12 / 14 / 17 / 21 / 28 / 42px steps.
- Spacing base: 4px; common rhythm 8 / 12 / 16 / 24 / 32.
- Radius: 12px controls; 20px content panels.
- Shadow: one restrained soft elevation; do not stack strong shadow and heavy border.
- Background: #F4F3F1.
- Surface: #FBFAF8.
- Foreground: #1E1C23.
- Muted: #807B86.
- Border: #E5E1DC.
- Accent: #6853C8.
- Accent surface: #EBE7FF.
- Success: #D9EEE8 / #28766A.
- Warning: #F4E0B4 / #966F21.
- Error: #F1D6DD / #A0445C.

## Layout and information hierarchy

The desktop layout keeps the complete sidebar. The mobile layout keeps a compact current-page button and a labelled menu button; the full permission-aware navigation opens as a bottom sheet. No module is removed from navigation. The first screen prioritizes 5–9 actionable metrics, then tasks, then detail.

Forms use tight spacing inside a group and generous spacing between groups. Daily reports remain one continuous form, with computed values visually distinct from editable fields. Lists use row density and progressive disclosure rather than tall cards.

## Interaction and states

Every primary action has default, hover, pressed, focus-visible, disabled and loading states. Async operations show progress on the initiating control. Destructive actions continue to require confirmation and identity verification. Modals close by explicit close action, backdrop or Escape where safe; focus and back behavior must remain recoverable.

Touch targets are at least 44px on mobile. Inputs remain at least 16px on touch screens to avoid iOS zoom. Color is never the only status signal; labels and icons accompany status colors.

## Motion

Motion is short and functional: 160–260ms ease-out for buttons, drawers and dialogs; only opacity and transform are animated. No decorative continuous motion. Respect prefers-reduced-motion.

## Scope of this implementation pass

This pass updates the shell, dashboard surfaces, mobile navigation, drawer hierarchy, forms, tables and modal contrast. It does not alter API routes, role checks, report calculations, ordering logic, product templates or stored data.

## Slop audit

- Avoids the generic purple-gradient dashboard by using a restrained single accent over warm neutrals.
- Avoids card-everything by using surface groups, rules and compact rows.
- Keeps the navigation complete and visible through the full sidebar / bottom sheet.
- Keeps numbers left-anchored or right-aligned with tabular numerals where applicable.
- Provides high-contrast focus rings, touch targets and reduced-motion fallbacks.


## Mobile console v3

The mobile navigation uses an iOS-inspired floating dock: two labelled 54px actions, current page and full menu, inside a dark translucent capsule with safe-area spacing. Secondary navigation opens as a bottom sheet with a grab handle, large touch targets, contained scrolling, explicit close action and full role-aware navigation. The design borrows platform ergonomics, not another product's brand.


## Light material v4

The recovered light theme now uses surface depth instead of bright outlines: warm-white planes, restrained inner highlights, and soft lower elevation. The mobile dock is viewport-bound with explicit width constraints and safe-area offsets; the sheet is height-capped and scroll-contained.

## V5.3.2 设计规范摘要（v10 视觉方向，替代已废弃的 V5.4.0 马卡龙 Bento）

- **底色与卡片**：底色 #f2f2f5；白卡 26px 圆角、顶部内高光；不要马卡龙彩色卡、不要彩色光斑、不要黑蓝色。
- **阴影与描边**：卡片三层阴影（0 1px 2px + 0 10px 26px + 0 26px 56px）+ 1px 斜向渐变金属玻璃折射边（`linear-gradient(#fff,#fff) padding-box, gradient border-box`）；hero 卡用虹彩版描边；次要表面只弱一档阴影、不加渐变描边。
- **天气**：不要大卡；总览顶栏日期边小 chip（跟随当前门店）+ 目标月历日期格右上角小天气符号（当天 + 未来 6 天）；走服务端 `/api/weather` 代理；门店坐标用前端 `STORES_GEO` 常量，奥莱店暂用西安数据并标注；无新数据库迁移。
- **导航**：移动端悬浮底栏 5 项，中央 + 为 48×48px 圆钮、不凸出、20px 字、淡淡小投影；按角色分流（店长/管理员写日报、运营下发目标）。
- **地图**：切页后 rAF + 120ms 懒初始化，每次切回 `invalidateSize()`，失败或容器高度 <50px 时内联 SVG 兜底（浅灰底、白主干道、黑水滴钉子，奥莱店无钉子）；容器底色 #eef0f3。
- **优惠占比**：实时算 `优惠 ÷ 营业额`，不写死；优惠卡与环比对比区都显示。
- **总览周期**：快捷 chips（今日/本周/本月/上月/自定义，选中=黑底白字 pill，默认本月），日期框只在自定义时展开；hero 标题随 chips 切换。
- **手机端 390px**：hero 数字 ≤480px 时 34px；表格包 `.tableWrap` 横向滚动、min-width 560px；地图手机 300px；输入框 16px；可点目标 ≥44px；应用按钮手机端全宽 44px；日历格 390px 隐藏实收值、保留天气符号；safe-area。
- **动效**：按压反馈在 pointer-down 瞬间给，只做 transform/opacity，120ms ease-out，`:active scale(.97)`；hover 只在细指针设备上；尊重 `prefers-reduced-motion`。
- **真实数据原则**：能用真实数据的全部用真实数据；拿不到的要么不显示、要么明确标注“示例”，不编看着像真的数字。
