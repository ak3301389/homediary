import {
    auth, db, loginWithEmail, signOut, onAuthStateChanged, doc, setDoc, getDoc
} from "./firebase-sync.js";

const authBox = document.getElementById("auth-box");

let currentUser = null;
window.currentUser = null;

onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    window.currentUser = user;

    if (user) {
        authBox.innerHTML = `
      <div class="auth-user">
        <span class="auth-status" id="cloud-sync-status">Синхронизация...</span>
        ${user.photoURL ? `<img src="${user.photoURL}" alt="">` : ''}
        <span>${user.displayName || user.email}</span>
        <button id="btn-logout" class="btn-ghost">Выйти</button>
      </div>
    `;
        document.getElementById("btn-logout").addEventListener("click", () => signOut(auth));

        await loadFromCloud(user.uid);
    } else {
        authBox.innerHTML = `
      <div class="auth-actions">
        <button type="button" id="btn-email-login" class="btn-ghost">Войти</button>
      </div>
    `;
        document.getElementById("btn-email-login").addEventListener("click", openEmailLogin);
    }
});

// Приводим метку обновления к числу (мс с epoch).
// Поддерживаем оба формата: число (Date.now()) и ISO-строку.
// Строковое сравнение здесь недопустимо: "2026-12-01T10:00:00.000Z"
// и число 1764750600000 сравнивались бы некорректно.
function updatedAtMs(value) {
    if (value === null || value === undefined || value === "") return 0;
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(String(value));
    return Number.isNaN(parsed) ? 0 : parsed;
}

async function loadFromCloud(uid) {
    try {
        const docRef = doc(db, "users", uid);
        const snap = await getDoc(docRef);
        if (!snap.exists()) {
            // В облаке данных нет — отправляем туда локальные.
            await saveToCloud(uid);
            return;
        }

        const data = snap.data();
        const cloudUpdated = data.updatedAt || "";
        const localUpdated = localStorage.getItem("home_updated_at") || "";
        const localMs = updatedAtMs(localUpdated);
        const cloudMs = updatedAtMs(cloudUpdated);

        // Локальная версия такая же или новее облачной — облако её не затирает.
        // localMs === 0 значит, что локальной метки нет вовсе (первый запуск
        // или чистый браузер): тогда актуальными считаем облачные данные.
        if (localMs > 0 && localMs >= cloudMs) {
            if (localMs > cloudMs) {
                // Локальные правки новее (офлайн или предыдущее сохранение
                // не дошло) — отправляем их в облако, localStorage не трогаем.
                await saveToCloud(uid);
                if (window.reloadFromStorage) window.reloadFromStorage();
                updateSyncStatus("Локальные данные новее — сохранено в облако");
            } else {
                updateSyncStatus("Данные актуальны");
            }
            return;
        }

        // Иначе актуальны облачные данные — кладём их в localStorage
        // и перечитываем в память, чтобы UI и дальнейшие сохранения
        // работали с актуальным состоянием, а не со старым.
        localStorage.setItem("home_tasks_v1", JSON.stringify(data.tasks || []));
        localStorage.setItem("home_log_v1", JSON.stringify(data.log || []));
        localStorage.setItem("home_settings_v1", JSON.stringify(data.settings || {}));
        localStorage.setItem("home_snoozes_v1", JSON.stringify(data.snoozes || {}));
        // Метку берём ровно из документа, чтобы локальное и облачное
        // состояние описывали одну и ту же версию данных.
        localStorage.setItem("home_updated_at", data.updatedAt ? String(data.updatedAt) : "");
        if (window.reloadFromStorage) window.reloadFromStorage();
        else if (window.renderAll) window.renderAll();
        updateSyncStatus("Облако загружено");
    } catch (e) {
        console.error("Ошибка загрузки из облака:", e);
        updateSyncStatus("Ошибка загрузки");
    }
}

// Последовательная очередь сохранений: параллельные вызовы setDoc
// выполняются строго друг за другом, иначе более старый снимок
// мог бы дойти до облака последним и затереть новый.
let saveQueue = Promise.resolve();

export async function saveToCloud(uid) {
    if (!uid) return;
    saveQueue = saveQueue.then(() => pushSnapshot(uid)).catch(() => { });
    return saveQueue;
}

async function pushSnapshot(uid) {
    updateSyncStatus("Сохранение...");
    try {
        // Метку не создаём заново: берём ту же, что уже лежит локально,
        // чтобы облако и localStorage описывали одну и ту же версию.
        // Нет метки (первый запуск) — ставим актуальную и запоминаем локально.
        let updatedAt = localStorage.getItem("home_updated_at");
        if (!updatedAt) {
            updatedAt = new Date().toISOString();
            localStorage.setItem("home_updated_at", updatedAt);
        }
        const docRef = doc(db, "users", uid);
        await setDoc(docRef, {
            tasks: JSON.parse(localStorage.getItem("home_tasks_v1") || "[]"),
            log: JSON.parse(localStorage.getItem("home_log_v1") || "[]"),
            settings: JSON.parse(localStorage.getItem("home_settings_v1") || "{}"),
            snoozes: JSON.parse(localStorage.getItem("home_snoozes_v1") || "{}"),
            updatedAt: updatedAt
        }, { merge: true });
        updateSyncStatus("Сохранено в облако");
    } catch (e) {
        console.error("Ошибка сохранения в облако:", e);
        updateSyncStatus("Ошибка сохранения");
    }
}

function updateSyncStatus(text) {
    const el = document.getElementById("cloud-sync-status");
    if (el) el.textContent = text;
}

window.saveToCloud = saveToCloud;

// ── Вход по Email + паролю ────────────────────────────────────────────
// Единственный путь входа в приложении: в Android WebView и в Electron
// всплывающее окно Google блокируется (signInWithPopup не открывается),
// а signInWithEmailAndPassword работает всегда.
const loginModal = document.getElementById("login-modal");
const loginForm = document.getElementById("email-login-form");
const loginErrorEl = document.getElementById("login-error");
const loginSubmitBtn = document.getElementById("btn-login-submit");

// Коды ошибок Firebase Auth → понятные пользователю фразы.
const AUTH_ERRORS = {
    "auth/invalid-email": "Неверный формат Email",
    "auth/missing-password": "Введите пароль",
    "auth/wrong-password": "Неверный пароль",
    "auth/user-not-found": "Пользователь с таким Email не найден",
    "auth/invalid-credential": "Неверный Email или пароль",
    "auth/invalid-login-credentials": "Неверный Email или пароль",
    "auth/user-disabled": "Учётная запись отключена",
    "auth/too-many-requests": "Слишком много попыток. Попробуйте позже",
    "auth/network-request-failed": "Нет связи с сетью",
    "auth/operation-not-allowed": "Вход по Email не включён в консоли Firebase",
    "auth/configuration-not-found": "Включите Email/Password в Firebase Authentication",
    "auth/unauthorized-domain": "Домен не добавлен в разрешённые в Firebase"
};

function authErrorMessage(err) {
    if (!err) return "Не удалось войти";
    return AUTH_ERRORS[err.code] || err.message || "Не удалось войти";
}

function setLoginError(text) {
    if (loginErrorEl) loginErrorEl.textContent = text || "";
}

function openEmailLogin() {
    if (!loginModal) return;
    setLoginError("");
    loginModal.classList.remove("hidden");
    const emailInput = loginForm ? loginForm.elements.email : null;
    if (emailInput) emailInput.focus();
}

function closeEmailLogin() {
    if (!loginModal) return;
    loginModal.classList.add("hidden");
    setLoginError("");
}

if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const email = loginForm.elements.email.value;
        const password = loginForm.elements.password.value;

        setLoginError("");
        if (loginSubmitBtn) {
            loginSubmitBtn.disabled = true;
            loginSubmitBtn.textContent = "Входим...";
        }
        try {
            await loginWithEmail(email, password);
            loginForm.reset();
            closeEmailLogin();
        } catch (err) {
            console.error("Ошибка входа по Email:", err);
            setLoginError(authErrorMessage(err));
        } finally {
            if (loginSubmitBtn) {
                loginSubmitBtn.disabled = false;
                loginSubmitBtn.textContent = "Войти";
            }
        }
    });
}

const loginCancelBtn = document.getElementById("btn-login-cancel");
if (loginCancelBtn) loginCancelBtn.addEventListener("click", closeEmailLogin);

// Клик по затемнённому фону закрывает модалку, как и кнопка «Отмена».
if (loginModal) {
    loginModal.addEventListener("click", (e) => {
        if (e.target === loginModal) closeEmailLogin();
    });
}

window.openEmailLogin = openEmailLogin;
window.closeEmailLogin = closeEmailLogin;
window.loginWithEmail = loginWithEmail;