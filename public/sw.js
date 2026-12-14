/* V5.3.49 · 最小 service worker：只为满足安卓「添加到主屏幕」可安装条件。
   fetch 直通网络、不缓存任何东西（绝不缓存 index.html/API），避免旧版本和旧数据。 */
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request));
});
