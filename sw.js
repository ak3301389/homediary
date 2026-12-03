const CACHE = 'home-tasks-1796245036295';
const ASSETS = [
  "./",
  "./index.html",
  "./app.js",
  "./style.css",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => { }));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);

  // Ранний выход БЕЗ event.respondWith: сервис-воркер вообще не должен
  // вмешиваться в запросы авторизации Firebase (signInWithPopup) и Google API.
  // Иначе попытка закэшировать /__/auth/* или ответы *.googleapis.com
  // подсовывает устаревший ответ и вход в аккаунт «зависает».
  if (
    url.pathname.startsWith("/__/auth/") ||
    url.pathname.startsWith("/__/firebase/") ||
    url.hostname === "accounts.google.com" ||
    url.hostname.endsWith(".googleapis.com")
  ) {
    return;
  }

  if (e.request.method !== "GET") return;

  // Не перехватываем запросы к другим доменам (GitHub API, Firebase и т.п.),
  // иначе можно отдать устаревший закэшированный ответ (например, старый sha файла).
  if (url.origin !== self.location.origin) return;

  const isNavigation = e.request.mode === "navigate";
  const isCodeFile = url.pathname.endsWith(".html") || url.pathname.endsWith(".js") || url.pathname.endsWith(".css") || url.pathname === "/";

  if (isNavigation || isCodeFile) {
    e.respondWith(
      // cache: "no-store" — обязательная пара к заголовку immutable в
      // firebase.json: без него сетевой fetch может отдать старый app.js /
      // style.css из HTTP-кэша, и новая версия не доедет до пользователя.
      fetch(e.request, { cache: "no-store" })
        .then((resp) => {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => { });
          return resp;
        })
        .catch(() => caches.match(e.request))
    );
  } else {
    e.respondWith(
      caches.match(e.request).then((hit) => {
        return hit || fetch(e.request).then((resp) => {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => { });
          return resp;
        });
      })
    );
  }
});











