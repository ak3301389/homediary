import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, setDoc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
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

export {
    auth,
    db,
    provider,
    signInWithPopup,
    signOut,
    onAuthStateChanged,
    doc,
    setDoc,
    getDoc
};