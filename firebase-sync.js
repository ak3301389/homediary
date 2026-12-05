// SDK лежит рядом с приложением (vendor/firebase), поэтому приложение
// работает без обращений к внешнему CDN — в том числе офлайн и в
// Android WebView / Electron, где внешние домены могут быть недоступны.
import { initializeApp } from "./vendor/firebase/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, signOut, onAuthStateChanged } from "./vendor/firebase/firebase-auth.js";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, setDoc, getDoc } from "./vendor/firebase/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Современный способ включения офлайн-кэша Firestore (SDK 10.x):
// initializeFirestore + persistentLocalCache вместо устаревшего
// enableIndexedDbPersistence. persistentMultipleTabManager корректно
// синхронизирует кэш между несколькими открытыми вкладками, поэтому
// ошибки failed-precondition «несколько вкладок» больше не возникает.
// Если браузер не поддерживает IndexedDB/Persistence, откатываемся на
// обычный getFirestore, чтобы приложение продолжало работать онлайн.
let db;
try {
    db = initializeFirestore(app, {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
    });
} catch (err) {
    console.warn("Firestore: офлайн-кэш недоступен, работаем без него.", err);
    db = getFirestore(app);
}

const provider = new GoogleAuthProvider();

// Вход по Email + паролю — резервный (и основной для WebView/Electron) путь:
// signInWithPopup там блокируется, потому что всплывающее окно не открывается.
// Промис не перехватываем: UI сам показывает текст ошибки пользователю.
function loginWithEmail(email, password) {
    const cleanEmail = String(email || "").trim();
    if (!cleanEmail || !password) {
        return Promise.reject(new Error("Укажите Email и пароль"));
    }
    return signInWithEmailAndPassword(auth, cleanEmail, password);
}

export {
    auth,
    db,
    provider,
    signInWithPopup,
    signInWithEmailAndPassword,
    loginWithEmail,
    signOut,
    onAuthStateChanged,
    doc,
    setDoc,
    getDoc
};