// Firebase 云端同步（compat SDK）：登录 + Firestore 实时监听 + 离线缓存 + 旧本地数据迁移 + 同步状态
(function () {
  "use strict";

  const fbConfig = {
    apiKey: "AIzaSyCFhWCxItaYLXtwOl2Gh4uYH09CE6oH0ds",
    authDomain: "hiepphat-finance.firebaseapp.com",
    projectId: "hiepphat-finance",
    storageBucket: "hiepphat-finance.firebasestorage.app",
    messagingSenderId: "356400225813",
    appId: "1:356400225813:web:a418120a381607bcff781c",
  };

  firebase.initializeApp(fbConfig);
  const auth = firebase.auth();
  const db = firebase.firestore();
  auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});
  // 离线缓存：多标签页同步；部分环境（如个别 WebView）不支持时忽略
  db.enablePersistence({ synchronizeTabs: true }).catch(() => {});

  const COLLECTIONS = ["batches", "invoices", "payments", "kv"];
  const snapMeta = {};   // 每个集合最近一次快照元数据
  const snapErrors = {}; // 每个集合最近一次错误
  const cloud = {
    user: null, ready: false,
    data: { batches: [], invoices: [], payments: [], kv: [] },
    listeners: [], statusListeners: [],
    status: "loading", lastSyncAt: null,

    login(email, password) {
      return auth.signInWithEmailAndPassword(email, password);
    },
    logout() { return auth.signOut(); },

    upsert(cname, obj) {
      const id = String(obj.id != null ? obj.id : obj.key);
      return db.collection(cname).doc(id).set(JSON.parse(JSON.stringify(obj)));
    },
    remove(cname, id) {
      return db.collection(cname).doc(String(id)).delete();
    },
    // 同一月份的批次、发票、收款和支出作为一个原子批次删除，避免只删一半。
    removeGroup(ops) {
      if (!ops.length) return Promise.resolve();
      if (ops.length > 450) return Promise.reject(new Error("单次删除记录过多，请先备份后分批处理"));
      const batch = db.batch();
      ops.forEach(op => batch.delete(db.collection(op.cname).doc(String(op.id))));
      return batch.commit();
    },

    onData(cb) { this.listeners.push(cb); },
    onStatus(cb) { this.statusListeners.push(cb); },
    _emit() { this.listeners.forEach(cb => cb(this.data)); },
    _emitStatus() { this.statusListeners.forEach(cb => cb(this.status, this.lastSyncAt)); },

    /* 汇总各集合快照，得出整体同步状态：
       loading 连接中 / online 已同步 / syncing 本地改动待上传 / offline 离线缓存 / error 出错 / signedout 未登录 */
    _refreshStatus() {
      if (!this.user) { this.status = "signedout"; }
      else if (Object.keys(snapErrors).length) { this.status = "error"; }
      else {
        const reported = COLLECTIONS.every(c => snapMeta[c]);
        if (!reported) this.status = "loading";
        else if (COLLECTIONS.some(c => snapMeta[c].pendingWrites)) this.status = "syncing";
        else if (COLLECTIONS.some(c => snapMeta[c].fromCache)) this.status = "offline";
        else this.status = "online";
      }
      this._emitStatus();
    },

    start() {
      COLLECTIONS.forEach(cname => {
        db.collection(cname).onSnapshot(snap => {
          this.data[cname] = snap.docs.map(d => d.data());
          this.ready = true;
          snapMeta[cname] = {
            fromCache: !!snap.metadata.fromCache,
            pendingWrites: !!snap.metadata.hasPendingWrites,
          };
          if (!snap.metadata.fromCache) this.lastSyncAt = new Date();
          delete snapErrors[cname];
          this._refreshStatus();
          this._emit();
          if (cname === "invoices") this._maybeMigrate();
        }, err => {
          snapErrors[cname] = err;
          this._refreshStatus();
          console.warn("sync", cname, err);
        });
      });
      const goOnline = () => this._refreshStatus();
      window.addEventListener("online", goOnline);
      window.addEventListener("offline", goOnline);
    },

    /* 旧版 IndexedDB（ar-web-db）一次性迁移到云端，仅在云端无发票时执行 */
    _maybeMigrate() {
      if (this._migrated || this.data.invoices.length) { this._migrated = true; return; }
      this._migrated = true;
      const openOld = () => new Promise((resolve, reject) => {
        const r = indexedDB.open("ar-web-db", 2);
        r.onsuccess = e => resolve(e.target.result);
        r.onerror = reject;
      });
      const read = (old, store) => new Promise((resolve, reject) => {
        const q = old.transaction(store).objectStore(store).getAll();
        q.onsuccess = () => resolve(q.result);
        q.onerror = reject;
      });

      (async () => {
        try {
          const old = await openOld();
          const all = {};
          for (const s of COLLECTIONS) {
            try { all[s] = await read(old, s); } catch (e) { all[s] = []; }
          }
          const total = Object.values(all).reduce((n, a) => n + a.length, 0);
          if (!total) return;
          let batch = db.batch(), count = 0;
          for (const s of COLLECTIONS) {
            for (const obj of all[s] || []) {
              const id = String(obj.id != null ? obj.id : obj.key);
              batch.set(db.collection(s).doc(id), JSON.parse(JSON.stringify(obj)));
              if (++count % 400 === 0) { await batch.commit(); batch = db.batch(); }
            }
          }
          await batch.commit();
          console.log("本地旧数据已迁移到云端：" + count);
        } catch (e) { console.warn("旧数据迁移失败：", e); }
      })();
    },
  };

  auth.onAuthStateChanged(user => {
    cloud.user = user;
    if (user) {
      if (!cloud._started) { cloud._started = true; cloud.start(); }
      cloud._refreshStatus();
      document.dispatchEvent(new CustomEvent("auth-changed", { detail: { user: true } }));
    } else {
      cloud._refreshStatus();
      document.dispatchEvent(new CustomEvent("auth-changed", { detail: { user: false } }));
    }
  });

  window.Cloud = cloud;
})();
