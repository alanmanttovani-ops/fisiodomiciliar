/**
 * ============================================================================
 * CAMADA DE PERSISTÊNCIA LOCAL OFFLINE-FIRST (db.js - IndexedDB)
 * ============================================================================
 * Estrutura de Object Stores conforme Especificação Técnica:
 * 1. dados_cache        -> Espelho local das abas da planilha indexado por id_registro
 * 2. fila_sync          -> Operações create | update | delete aguardando envio
 * 3. arquivos_pendentes -> Blobs/Base64 comprimidos aguardando upload ao Drive
 * ============================================================================
 */

const LocalDB = (() => {
  const DB_NAME = "FisioHomePWA_DB";
  const DB_VERSION = 1;

  const STORES = {
    CACHE: "dados_cache",
    QUEUE: "fila_sync",
    FILES: "arquivos_pendentes"
  };

  let dbInstance = null;

  /**
   * Abre (ou cria) o banco IndexedDB no navegador do celular/computador.
   */
  function open() {
    if (dbInstance) return Promise.resolve(dbInstance);

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        // 1. Store: dados_cache (chave primária: id_registro, índice por aba)
        if (!db.objectStoreNames.contains(STORES.CACHE)) {
          const cacheStore = db.createObjectStore(STORES.CACHE, {
            keyPath: APP_CONFIG.ID_COLUMN_NAME || "id_registro"
          });
          cacheStore.createIndex("by_aba", "_aba", { unique: false });
        }

        // 2. Store: fila_sync (operações offline ordenadas por timestamp)
        if (!db.objectStoreNames.contains(STORES.QUEUE)) {
          const queueStore = db.createObjectStore(STORES.QUEUE, {
            keyPath: "uuid"
          });
          queueStore.createIndex("by_id_registro", "id_registro", { unique: false });
          queueStore.createIndex("by_aba", "aba", { unique: false });
          queueStore.createIndex("by_timestamp", "timestamp", { unique: false });
        }

        // 3. Store: arquivos_pendentes (anexos/fotos/assinaturas comprimidos)
        if (!db.objectStoreNames.contains(STORES.FILES)) {
          const filesStore = db.createObjectStore(STORES.FILES, {
            keyPath: "file_uuid"
          });
          filesStore.createIndex("by_id_registro", "id_registro", { unique: false });
        }
      };

      request.onsuccess = (event) => {
        dbInstance = event.target.result;
        dbInstance.onversionchange = () => {
          dbInstance.close();
          dbInstance = null;
        };
        resolve(dbInstance);
      };

      request.onerror = () => {
        reject(request.error || new Error("Falha ao inicializar IndexedDB."));
      };
    });
  }

  /**
   * Utilitário interno para transações Promise-based.
   */
  async function withStore(storeName, mode, callback) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;

      try {
        result = callback(store, tx);
      } catch (err) {
        reject(err);
        return;
      }

      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error(`Erro na transação (${storeName})`));
      tx.onabort = () => reject(tx.error || new Error(`Transação abortada (${storeName})`));
    });
  }

  function reqToPromise(idbRequest) {
    return new Promise((resolve, reject) => {
      idbRequest.onsuccess = () => resolve(idbRequest.result);
      idbRequest.onerror = () => reject(idbRequest.error);
    });
  }

  /**
   * ==========================================================================
   * OPERAÇÕES EM `dados_cache`
   * ==========================================================================
   */

  /**
   * Retorna todos os registros locais de uma determinada aba.
   */
  async function getAllByAba(aba) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORES.CACHE, "readonly");
      const store = tx.objectStore(STORES.CACHE);
      const idx = store.index("by_aba");
      const req = idx.getAll(IDBKeyRange.only(aba));

      req.onsuccess = () => {
        const list = (req.result || []).map((item) => {
          const copy = { ...item };
          delete copy._aba;
          return copy;
        });
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Retorna um registro único pelo seu `id_registro`.
   */
  async function getById(id_registro) {
    if (!id_registro) return null;
    const db = await open();
    const tx = db.transaction(STORES.CACHE, "readonly");
    const rec = await reqToPromise(tx.objectStore(STORES.CACHE).get(String(id_registro)));
    if (!rec) return null;
    const clean = { ...rec };
    delete clean._aba;
    return clean;
  }

  /**
   * Grava ou atualiza um registro no espelho local `dados_cache`.
   */
  async function putCacheRecord(aba, record) {
    const idField = APP_CONFIG.ID_COLUMN_NAME || "id_registro";
    const idVal = String(record[idField] || "").trim();
    if (!idVal) throw new Error("Registro sem id_registro não pode entrar no cache.");

    const toStore = {
      ...record,
      [idField]: idVal,
      _aba: aba
    };

    await withStore(STORES.CACHE, "readwrite", (store) => {
      store.put(toStore);
    });
    return record;
  }

  /**
   * Remove um registro do espelho local `dados_cache`.
   */
  async function removeCacheRecord(id_registro) {
    if (!id_registro) return;
    await withStore(STORES.CACHE, "readwrite", (store) => {
      store.delete(String(id_registro));
    });
  }

  /**
   * Atualiza o cache local de uma aba com os dados vindos do Google Sheets,
   * preservando registros que possuem alterações locais ainda pendentes na `fila_sync`.
   */
  async function mergeServerTable(aba, serverRecords) {
    const queue = await getSyncQueue();
    const pendingIds = new Set(
      queue.filter((q) => q.aba === aba).map((q) => String(q.id_registro))
    );
    const deletedPendingIds = new Set(
      queue.filter((q) => q.aba === aba && q.op === "delete").map((q) => String(q.id_registro))
    );

    const existingLocal = await getAllByAba(aba);
    const idField = APP_CONFIG.ID_COLUMN_NAME || "id_registro";
    const serverIds = new Set((serverRecords || []).map((r) => String(r[idField])));

    await withStore(STORES.CACHE, "readwrite", (store) => {
      // Remove registros locais que foram apagados no servidor (exceto pendentes locais)
      existingLocal.forEach((loc) => {
        const id = String(loc[idField]);
        if (!serverIds.has(id) && !pendingIds.has(id)) {
          store.delete(id);
        }
      });

      // Insere/atualiza registros vindos do servidor sem sobrescrever edições locais na fila
      (serverRecords || []).forEach((srv) => {
        const id = String(srv[idField] || "").trim();
        if (!id || pendingIds.has(id) || deletedPendingIds.has(id)) return;
        store.put({
          ...srv,
          [idField]: id,
          status_sync: "sincronizado",
          _aba: aba
        });
      });
    });
  }

  /**
   * ==========================================================================
   * OPERAÇÕES EM `fila_sync` (COM COALESCÊNCIA INTELIGENTE OFFLINE)
   * ==========================================================================
   */

  /**
   * Retorna todas as operações pendentes em ordem cronológica.
   */
  async function getSyncQueue() {
    const db = await open();
    const tx = db.transaction(STORES.QUEUE, "readonly");
    const all = await reqToPromise(tx.objectStore(STORES.QUEUE).getAll());
    return (all || []).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  }

  /**
   * Enfileira uma operação `create`, `update` ou `delete`.
   * Coalescência:
   * - Se um registro criado offline sofrer `update` antes de sincronizar, atualiza o payload do `create`.
   * - Se sofrer `delete` antes do `create` ir ao servidor, cancela o `create` local sem tráfego desnecessário.
   */
  async function enqueueSync({ op, aba, id_registro, payload = {} }) {
    const cleanId = String(id_registro || "").trim();
    if (!cleanId || !aba) throw new Error("enqueueSync requer aba e id_registro.");

    const existingQueue = await getSyncQueue();
    const sameRecordOps = existingQueue.filter(
      (item) => item.aba === aba && String(item.id_registro) === cleanId
    );

    const pendingCreate = sameRecordOps.find((item) => item.op === "create");
    const pendingUpdate = sameRecordOps.find((item) => item.op === "update");

    if (op === "update" && pendingCreate) {
      pendingCreate.payload = { ...pendingCreate.payload, ...payload };
      pendingCreate.timestamp = Date.now();
      await withStore(STORES.QUEUE, "readwrite", (store) => store.put(pendingCreate));
      return pendingCreate;
    }

    if (op === "update" && pendingUpdate) {
      pendingUpdate.payload = { ...pendingUpdate.payload, ...payload };
      pendingUpdate.timestamp = Date.now();
      await withStore(STORES.QUEUE, "readwrite", (store) => store.put(pendingUpdate));
      return pendingUpdate;
    }

    if (op === "delete" && pendingCreate) {
      // Registro nunca chegou ao servidor: limpa operações da fila e arquivos pendentes vinculados
      await withStore(STORES.QUEUE, "readwrite", (store) => {
        sameRecordOps.forEach((i) => store.delete(i.uuid));
      });
      await removePendingFilesByRecord(cleanId);
      return null;
    }

    if (op === "delete") {
      // Remove updates anteriores e registra apenas o delete definitivo
      await withStore(STORES.QUEUE, "readwrite", (store) => {
        sameRecordOps.forEach((i) => store.delete(i.uuid));
        store.put({
          uuid: APP_UTILS.generateRecordId(false),
          op: "delete",
          aba,
          id_registro: cleanId,
          payload: { [APP_CONFIG.ID_COLUMN_NAME]: cleanId },
          timestamp: Date.now()
        });
      });
      return true;
    }

    const item = {
      uuid: APP_UTILS.generateRecordId(false),
      op,
      aba,
      id_registro: cleanId,
      payload,
      timestamp: Date.now()
    };

    await withStore(STORES.QUEUE, "readwrite", (store) => store.put(item));
    return item;
  }

  /**
   * Remove itens confirmados da `fila_sync` e marca os registros locais como sincronizados.
   */
  async function confirmSyncedItems(processedItems) {
    if (!Array.isArray(processedItems) || processedItems.length === 0) return;

    await withStore(STORES.QUEUE, "readwrite", (store) => {
      processedItems.forEach((p) => {
        if (p.uuid) store.delete(p.uuid);
      });
    });

    for (const p of processedItems) {
      if (p.op !== "delete" && p.id_registro) {
        const db = await open();
        const tx = db.transaction(STORES.CACHE, "readwrite");
        const store = tx.objectStore(STORES.CACHE);
        const existing = await reqToPromise(store.get(String(p.id_registro)));
        if (existing) {
          existing.status_sync = "sincronizado";
          store.put(existing);
        }
      }
    }
  }

  /**
   * ==========================================================================
   * OPERAÇÕES EM `arquivos_pendentes` (UPLOAD OFFLINE PARA GOOGLE DRIVE)
   * ==========================================================================
   */

  /**
   * Salva um arquivo comprimido (Base64) vinculado ao `id_registro` para upload assim que houver rede.
   */
  async function savePendingFile({
    file_uuid,
    id_registro,
    aba,
    fileName,
    mimeType,
    base64,
    sizeBytes,
    urlField = "anexo_url",
    idField = "anexo_drive_id",
    extraUrlField = ""
  }) {
    const entry = {
      file_uuid: file_uuid || APP_UTILS.generateRecordId(false),
      id_registro: String(id_registro),
      aba,
      fileName: fileName || `arquivo_${Date.now()}.jpg`,
      mimeType: mimeType || "image/jpeg",
      base64,
      sizeBytes: sizeBytes || 0,
      urlField,
      idField,
      extraUrlField,
      timestamp: Date.now()
    };

    await withStore(STORES.FILES, "readwrite", (store) => store.put(entry));
    return entry;
  }

  async function getPendingFiles() {
    const db = await open();
    const tx = db.transaction(STORES.FILES, "readonly");
    const list = await reqToPromise(tx.objectStore(STORES.FILES).getAll());
    return (list || []).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  }

  async function removePendingFile(file_uuid) {
    if (!file_uuid) return;
    await withStore(STORES.FILES, "readwrite", (store) => store.delete(file_uuid));
  }

  async function removePendingFilesByRecord(id_registro) {
    const files = await getPendingFiles();
    const matches = files.filter((f) => String(f.id_registro) === String(id_registro));
    if (matches.length === 0) return;
    await withStore(STORES.FILES, "readwrite", (store) => {
      matches.forEach((m) => store.delete(m.file_uuid));
    });
  }

  /**
   * Após upload concluído no Google Drive, injeta `url`/`previewUrl` e `id`
   * tanto no `dados_cache` quanto na operação pendente na `fila_sync`.
   */
  async function attachUploadedFileToRecord(pendingFile, uploadResult) {
    const recId = String(pendingFile.id_registro);
    const finalUrl =
      pendingFile.mimeType && pendingFile.mimeType.startsWith("image/")
        ? (uploadResult.previewUrl || uploadResult.url)
        : (uploadResult.url || uploadResult.previewUrl);

    // 1. Atualiza no espelho local dados_cache
    const db = await open();
    const txCache = db.transaction(STORES.CACHE, "readwrite");
    const storeCache = txCache.objectStore(STORES.CACHE);
    const cachedRec = await reqToPromise(storeCache.get(recId));
    if (cachedRec) {
      if (pendingFile.urlField) cachedRec[pendingFile.urlField] = finalUrl;
      if (pendingFile.idField) cachedRec[pendingFile.idField] = uploadResult.id;
      if (pendingFile.extraUrlField) cachedRec[pendingFile.extraUrlField] = finalUrl;
      storeCache.put(cachedRec);
    }

    // 2. Atualiza nos payloads da fila_sync
    const queue = await getSyncQueue();
    const matchingOps = queue.filter((q) => String(q.id_registro) === recId && q.op !== "delete");
    if (matchingOps.length > 0) {
      await withStore(STORES.QUEUE, "readwrite", (storeQueue) => {
        matchingOps.forEach((opItem) => {
          opItem.payload = opItem.payload || {};
          if (pendingFile.urlField) opItem.payload[pendingFile.urlField] = finalUrl;
          if (pendingFile.idField) opItem.payload[pendingFile.idField] = uploadResult.id;
          if (pendingFile.extraUrlField) opItem.payload[pendingFile.extraUrlField] = finalUrl;
          storeQueue.put(opItem);
        });
      });
    }

    await removePendingFile(pendingFile.file_uuid);
  }

  /**
   * ==========================================================================
   * HELPERS DE ALTO NÍVEL PARA CRUD OFFLINE-FIRST
   * ==========================================================================
   */

  /**
   * Salva (cria ou atualiza) um registro localmente, grava eventual arquivo pendente,
   * adiciona na `fila_sync` e solicita Background Sync ao Service Worker.
   */
  async function saveRecord(aba, data, isUpdate = false, pendingFileConfig = null) {
    const idCol = APP_CONFIG.ID_COLUMN_NAME || "id_registro";
    const now = new Date().toISOString();
    const idVal = data[idCol] ? String(data[idCol]).trim() : APP_UTILS.generateRecordId(true);

    let existing = null;
    if (isUpdate) {
      existing = await getById(idVal);
    }

    const record = {
      ...(existing || {}),
      ...data,
      [idCol]: idVal,
      criado_em: (existing && existing.criado_em) || data.criado_em || now,
      atualizado_em: now,
      status_sync: "pendente"
    };

    if (pendingFileConfig && pendingFileConfig.base64) {
      await savePendingFile({
        ...pendingFileConfig,
        id_registro: idVal,
        aba
      });
    }

    await putCacheRecord(aba, record);
    await enqueueSync({
      op: isUpdate && existing ? "update" : "create",
      aba,
      id_registro: idVal,
      payload: record
    });

    requestBackgroundSync();
    return record;
  }

  /**
   * Exclui um registro localmente e agenda a exclusão pelo `id_registro` no Sheets.
   */
  async function deleteRecord(aba, id_registro) {
    const cleanId = String(id_registro || "").trim();
    if (!cleanId) return;
    await removeCacheRecord(cleanId);
    await enqueueSync({
      op: "delete",
      aba,
      id_registro: cleanId
    });
    requestBackgroundSync();
  }

  /**
   * Retorna a contagem total de pendências (operações + uploads) aguardando conexão.
   */
  async function countPendingTotal() {
    const [q, f] = await Promise.all([getSyncQueue(), getPendingFiles()]);
    return q.length + f.length;
  }

  function requestBackgroundSync() {
    if ("serviceWorker" in navigator && "SyncManager" in window) {
      navigator.serviceWorker.ready
        .then((reg) => reg.sync.register("pwa-sync-queue"))
        .catch(() => {});
    }
  }

  return {
    open,
    getAllByAba,
    getById,
    putCacheRecord,
    removeCacheRecord,
    mergeServerTable,
    getSyncQueue,
    enqueueSync,
    confirmSyncedItems,
    savePendingFile,
    getPendingFiles,
    removePendingFile,
    attachUploadedFileToRecord,
    saveRecord,
    deleteRecord,
    countPendingTotal
  };
})();

if (typeof window !== "undefined") {
  window.LocalDB = LocalDB;
}
