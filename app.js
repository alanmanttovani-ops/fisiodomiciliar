/**
 * ============================================================================
 * CONTROLADOR PRINCIPAL DO APLICATIVO (app.js)
 * ============================================================================
 * Integra:
 * - config.js (APP_CONFIG e APP_UTILS)
 * - db.js (LocalDB - IndexedDB com dados_cache, fila_sync, arquivos_pendentes)
 * - sw.js (Service Worker Offline-First, Background Sync e Web Push)
 * - Code.gs (Backend Google Apps Script + Sheets + Drive + Groq IA)
 * ============================================================================
 */

const App = (() => {
  // Estado reativo em memória espelhando o IndexedDB para renderização instantânea
  const state = {
    activeTab: "inicio",
    dashPeriod: "mes", // hoje | semana | mes
    agendaMode: "dia", // dia | semana
    agendaDate: todayISO(),
    agendaFilter: "todos",
    pacSearch: "",
    pacFilter: "todos",
    selectedPacienteId: null,
    prontTab: "resumo",
    finMonth: todayISO().slice(0, 7),
    finTab: "visao_geral",
    cfgTab: "perfil",
    isSyncing: false,
    deferredInstallPrompt: null,
    tables: {
      usuarios_profissional: [],
      pacientes: [],
      anamneses: [],
      planos_pacotes: [],
      atendimentos: [],
      recebimentos: [],
      despesas: [],
      anexos_paciente: [],
      templates_config: [],
      dispositivos_push: []
    }
  };

  /**
   * ==========================================================================
   * 1. INICIALIZAÇÃO, SERVICE WORKER E DETECÇÃO DE INSTALAÇÃO (ANDROID / iOS)
   * ==========================================================================
   */

  async function init() {
    APP_UTILS.applyBrandIdentityToDom();
    setupInstallDetection();
    registerServiceWorker();
    bindGlobalEvents();

    // Define valores iniciais nos seletores de data e mês
    const elAgendaDate = document.getElementById("input-agenda-date");
    if (elAgendaDate) elAgendaDate.value = state.agendaDate;

    const elFinMonth = document.getElementById("input-fin-month");
    if (elFinMonth) elFinMonth.value = state.finMonth;

    // 1º Passo Offline-First: carrega dados do IndexedDB imediatamente
    await LocalDB.open();
    await reloadStateFromLocalDB();
    ensureLocalFallbackSeeds();
    handleUrlParameters();
    renderAll();
    await updateSyncIndicator();

    // 2º Passo: sincroniza em segundo plano (cria abas na 1ª vez e baixa logo PNG)
    if (isBackendConfigured() && navigator.onLine) {
      syncWithServer(false);
    }

    // Timer periódico de sincronização automática
    setInterval(() => {
      if (isBackendConfigured() && navigator.onLine && !state.isSyncing) {
        syncWithServer(true);
      }
    }, APP_CONFIG.SYNC_INTERVAL_MS || 30000);
  }

  function isBackendConfigured() {
    const url = APP_CONFIG.APPS_SCRIPT_URL || "";
    return url.startsWith("https://") && !url.includes("SEU_DEPLOYMENT_ID");
  }

  /**
   * Registra o Service Worker (`sw.js`) e escuta mensagens de Background Sync e Push.
   */
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;

    navigator.serviceWorker
      .register("./sw.js")
      .catch((err) => console.warn("Aviso ao registrar Service Worker:", err));

    navigator.serviceWorker.addEventListener("message", (event) => {
      const msg = event.data || {};
      if (msg.type === "TRIGGER_OFFLINE_SYNC" && navigator.onLine) {
        syncWithServer(true);
      }
      if (msg.type === "NAVIGATE_TO" && msg.url) {
        try {
          const parsed = new URL(msg.url, window.location.origin);
          const tab = parsed.searchParams.get("tab");
          if (tab) switchTab(tab);
        } catch (_) {}
      }
    });
  }

  /**
   * Detecção automática de instalação PWA para Android/Desktop (Chromium) e iOS (Safari).
   */
  function setupInstallDetection() {
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;

    if (isStandalone) return; // Já instalado: mantém todos os banners ocultos

    const bannerChromium = document.getElementById("install-banner-chromium");
    const btnInstall = document.getElementById("btn-install-pwa");
    const btnDismissChromium = document.getElementById("btn-dismiss-chromium");

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      if (sessionStorage.getItem("pwa_dismiss_chromium") !== "1" && bannerChromium) {
        bannerChromium.classList.remove("hidden");
      }
    });

    if (btnInstall) {
      btnInstall.addEventListener("click", async () => {
        if (!state.deferredInstallPrompt) return;
        state.deferredInstallPrompt.prompt();
        await state.deferredInstallPrompt.userChoice;
        state.deferredInstallPrompt = null;
        bannerChromium.classList.add("hidden");
      });
    }

    if (btnDismissChromium) {
      btnDismissChromium.addEventListener("click", () => {
        sessionStorage.setItem("pwa_dismiss_chromium", "1");
        bannerChromium.classList.add("hidden");
      });
    }

    window.addEventListener("appinstalled", () => {
      if (bannerChromium) bannerChromium.classList.add("hidden");
      showToast("Aplicativo instalado na tela inicial!", "success");
    });

    // Detecção de iOS (iPhone / iPad no Safari)
    const ua = window.navigator.userAgent || "";
    const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
    const bannerIOS = document.getElementById("install-banner-ios");
    const btnDismissIOS = document.getElementById("btn-dismiss-ios");

    if (isIOS && localStorage.getItem("pwa_dismiss_ios") !== "1" && bannerIOS) {
      bannerIOS.classList.remove("hidden");
    }
    if (btnDismissIOS) {
      btnDismissIOS.addEventListener("click", () => {
        localStorage.setItem("pwa_dismiss_ios", "1");
        bannerIOS.classList.add("hidden");
      });
    }
  }

  /**
   * Lê parâmetros de atalho do `manifest.json` (?tab=agenda ou ?action=novo_atendimento).
   */
  function handleUrlParameters() {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    const action = params.get("action");

    if (tab && ["inicio", "agenda", "pacientes", "financeiro", "config"].includes(tab)) {
      switchTab(tab);
    }
    if (action === "novo_atendimento") {
      setTimeout(() => openAtendimentoModal(), 250);
    }
  }

  /**
   * ==========================================================================
   * 2. MOTOR DE SINCRONIZAÇÃO OFFLINE-FIRST + UPLOAD GOOGLE DRIVE + IA GROQ
   * ==========================================================================
   */

  async function reloadStateFromLocalDB() {
    const tableNames = Object.values(APP_CONFIG.TABLES);
    await Promise.all(
      tableNames.map(async (aba) => {
        state.tables[aba] = await LocalDB.getAllByAba(aba);
      })
    );
  }

  /**
   * Garante perfil e templates padrão em memória caso o app seja aberto offline antes do 1º sync.
   */
  function ensureLocalFallbackSeeds() {
    if (state.tables.usuarios_profissional.length === 0) {
      state.tables.usuarios_profissional = [
        {
          id_registro: "PROF-PERFIL-001",
          nome: "Fisioterapeuta Responsável",
          crefito: "",
          especialidade: "Fisioterapia Domiciliar",
          telefone: "",
          email: "",
          chave_pix: "",
          tipo_chave_pix: "CPF/Celular",
          valor_sessao_avulsa: 150,
          duracao_padrao_min: 50,
          custo_km_padrao: 1.5,
          pacotes_padrao_json: JSON.stringify([
            { nome: "Pacote 5 Sessões", sessoes: 5, valor_total: 700 },
            { nome: "Pacote 10 Sessões", sessoes: 10, valor_total: 1300 }
          ])
        }
      ];
    }

    if (state.tables.templates_config.length === 0) {
      state.tables.templates_config = [
        {
          id_registro: "TPL-WA-CAMINHO",
          tipo_template: "whatsapp",
          chave_atalho: "estou_a_caminho",
          titulo: "Aviso de Deslocamento",
          conteudo: "Olá, {{nome}}! Já estou a caminho para o nosso atendimento de fisioterapia. Chego em cerca de {{minutos}} minutos.",
          ativo: true
        },
        {
          id_registro: "TPL-WA-CONFIRMACAO",
          tipo_template: "whatsapp",
          chave_atalho: "confirmacao_amanha",
          titulo: "Confirmação de Horário",
          conteudo: "Olá, {{nome}}! Passando para confirmar nosso atendimento de fisioterapia em {{data}} às {{hora}}.",
          ativo: true
        },
        {
          id_registro: "TPL-WA-COBRANCA",
          tipo_template: "whatsapp",
          chave_atalho: "lembrete_pix",
          titulo: "Lembrete de Pagamento / Pix",
          conteudo: "Olá, {{nome}}! Segue lembrete do atendimento/plano de fisioterapia no valor de R$ {{valor}}. Chave Pix: {{chave_pix}}.",
          ativo: true
        },
        {
          id_registro: "TPL-COND-MARCHA",
          tipo_template: "conduta_evolucao",
          chave_atalho: "marcha",
          titulo: "Treino de Marcha e Equilíbrio",
          conteudo: "Realizado treino de transferência, equilíbrio estático/dinâmico e treino de marcha assistida com orientações domiciliares.",
          ativo: true
        },
        {
          id_registro: "TPL-COND-MMII",
          tipo_template: "conduta_evolucao",
          chave_atalho: "cinesio_mmii",
          titulo: "Cinesioterapia MMII",
          conteudo: "Mobilização articular global, alongamento e cinesioterapia ativa assistida/resistida para fortalecimento de MMII.",
          ativo: true
        }
      ];
    }
  }

  /**
   * Envia requisição POST ao Apps Script usando `text/plain;charset=utf-8` para evitar preflight CORS.
   */
  async function postToAppsScript(payload) {
    const res = await fetch(APP_CONFIG.APPS_SCRIPT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8"
      },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  /**
   * Ciclo completo de sincronização bidirecional:
   * 1. Envia `arquivos_pendentes` ao Google Drive e anexa URLs aos registros
   * 2. Envia `fila_sync` (`sync_batch`) com deduplicação por `id_registro`
   * 3. Baixa estado consolidado (`?action=init`), cria abas automaticamente na 1ª abertura e resolve logo PNG
   */
  async function syncWithServer(silent = false) {
    if (!isBackendConfigured()) {
      await updateSyncIndicator();
      if (!silent) {
        showToast("Configure a URL do Web App em config.js (APPS_SCRIPT_URL) para sincronizar com a planilha.", "warning");
      }
      return;
    }

    if (!navigator.onLine) {
      await updateSyncIndicator();
      if (!silent) showToast("Sem internet no momento. Seus lançamentos estão salvos na fila offline.", "warning");
      return;
    }

    if (state.isSyncing) return;
    state.isSyncing = true;
    await updateSyncIndicator();

    try {
      // Etapa 1: Upload de arquivos pendentes (fotos de exames, comprovantes, assinaturas)
      const pendingFiles = await LocalDB.getPendingFiles();
      for (const pf of pendingFiles) {
        const upRes = await postToAppsScript({
          action: "upload_file",
          file_uuid: pf.file_uuid,
          id_registro: pf.id_registro,
          fileName: pf.fileName,
          mimeType: pf.mimeType,
          base64: pf.base64
        });
        if (upRes && upRes.ok) {
          await LocalDB.attachUploadedFileToRecord(pf, upRes);
        }
      }

      // Etapa 2: Sincronização em lote da fila de operações CRUD
      const queue = await LocalDB.getSyncQueue();
      if (queue.length > 0) {
        const batchRes = await postToAppsScript({
          action: "sync_batch",
          operations: queue
        });
        if (batchRes && Array.isArray(batchRes.processed)) {
          await LocalDB.confirmSyncedItems(batchRes.processed);
        }
      }

      // Etapa 3: Bootstrap / Pull das abas da planilha + descoberta automática da logo PNG
      const initRes = await fetch(`${APP_CONFIG.APPS_SCRIPT_URL}?action=init`);
      const initData = await initRes.json();

      if (initData && initData.ok) {
        if (initData.logo && initData.logo.found) {
          APP_UTILS.setResolvedLogoFromBackend(initData.logo);
        }

        if (initData.tables) {
          for (const [aba, records] of Object.entries(initData.tables)) {
            await LocalDB.mergeServerTable(aba, records);
          }
        }

        await reloadStateFromLocalDB();
        ensureLocalFallbackSeeds();
        renderAll();

        if (!silent) {
          const msg = initData.schemaCreatedOrUpdated
            ? "Planilha inicializada com todas as abas e sincronizada!"
            : "Dados sincronizados com o Google Sheets!";
          showToast(msg, "success");
        }
      }
    } catch (err) {
      console.warn("Falha na sincronização:", err);
      if (!silent) {
        showToast("Não foi possível sincronizar agora. Dados seguem salvos no aparelho.", "warning");
      }
    } finally {
      state.isSyncing = false;
      await updateSyncIndicator();
    }
  }

  /**
   * Atualiza o indicador visual de status (Online, Sincronizando, Offline + contador ou Local).
   */
  async function updateSyncIndicator() {
    const pendingCount = await LocalDB.countPendingTotal();
    const dots = [document.getElementById("sync-dot"), document.getElementById("sidebar-sync-dot")];
    const labels = [document.getElementById("sync-label"), document.getElementById("sidebar-sync-text")];

    let dotClass = "online";
    let text = "Sincronizado";

    if (!isBackendConfigured()) {
      dotClass = "local";
      text = pendingCount > 0 ? `Local (${pendingCount})` : "Modo Local";
    } else if (state.isSyncing) {
      dotClass = "syncing";
      text = "Sincronizando...";
    } else if (!navigator.onLine) {
      dotClass = "offline";
      text = pendingCount > 0 ? `Offline (${pendingCount})` : "Offline";
    } else if (pendingCount > 0) {
      dotClass = "offline";
      text = `Pendente (${pendingCount})`;
    }

    dots.forEach((d) => {
      if (d) d.className = `sync-dot ${dotClass}`;
    });
    labels.forEach((l) => {
      if (l) l.textContent = text;
    });
  }

  /**
   * Comprime imagem no cliente usando `<canvas>` respeitando `APP_CONFIG.MAX_UPLOAD_MB`.
   * Aceita também arquivos PDF dentro do limite de tamanho.
   */
  async function compressOrReadAttachment(file) {
    if (!file) return null;
    const maxBytes = (APP_CONFIG.MAX_UPLOAD_MB || 5) * 1024 * 1024;

    if (!file.type.startsWith("image/")) {
      if (file.size > maxBytes) {
        throw new Error(`O arquivo excede o limite de ${APP_CONFIG.MAX_UPLOAD_MB} MB.`);
      }
      const base64 = await readFileAsDataURL(file);
      return {
        fileName: file.name,
        mimeType: file.type || "application/pdf",
        base64,
        sizeBytes: file.size
      };
    }

    // Compressão de imagem via HTML5 Canvas
    const rawDataUrl = await readFileAsDataURL(file);
    const img = await loadImageElement(rawDataUrl);

    const maxDim = 1400;
    let { width, height } = img;
    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.round(width * ratio);
      height = Math.round(height * ratio);
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    let quality = 0.78;
    let compressedDataUrl = canvas.toDataURL("image/jpeg", quality);
    while (compressedDataUrl.length * 0.75 > maxBytes && quality > 0.35) {
      quality -= 0.12;
      compressedDataUrl = canvas.toDataURL("image/jpeg", quality);
    }

    return {
      fileName: file.name.replace(/\.[^.]+$/, "") + ".jpg",
      mimeType: "image/jpeg",
      base64: compressedDataUrl,
      sizeBytes: Math.round(compressedDataUrl.length * 0.75)
    };
  }

  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Erro ao ler arquivo."));
      reader.readAsDataURL(file);
    });
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Falha ao processar imagem."));
      img.src = src;
    });
  }

  /**
   * Chama a IA da Groq via `Code.gs` (`ia_extrair`) para estruturar ditado/texto clínico em campos.
   */
  async function callGroqExtract(context, freeText) {
    if (!APP_CONFIG.GROQ_ENABLED) {
      throw new Error("IA desativada em config.js.");
    }
    if (!isBackendConfigured() || !navigator.onLine) {
      throw new Error("A extração com IA requer conexão online e APPS_SCRIPT_URL configurada.");
    }
    const res = await postToAppsScript({
      action: "ia_extrair",
      context,
      text: freeText,
      model: APP_CONFIG.GROQ_MODEL
    });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || "Falha na resposta da IA.");
    }
    return res.structured || {};
  }

  /**
   * Ativa ditado por voz nativo do navegador (Web Speech API) preenchendo qualquer textarea/input.
   */
  function startVoiceDictation(targetInputId, btnElement) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast("Use o microfone do teclado do celular para ditar neste navegador.", "warning");
      const el = document.getElementById(targetInputId);
      if (el) el.focus();
      return;
    }

    const rec = new SpeechRec();
    rec.lang = "pt-BR";
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    const originalLabel = btnElement ? btnElement.textContent : "";
    if (btnElement) btnElement.textContent = "🎙️ Ouvindo...";

    rec.onresult = (event) => {
      const transcript = event.results[0][0].transcript || "";
      const input = document.getElementById(targetInputId);
      if (input && transcript) {
        input.value = input.value ? `${input.value.trim()} ${transcript}` : transcript;
      }
    };
    rec.onerror = () => showToast("Não foi possível capturar o áudio.", "warning");
    rec.onend = () => {
      if (btnElement) btnElement.textContent = originalLabel;
    };
    rec.start();
  }

  /**
   * ==========================================================================
   * 3. NAVEGAÇÃO GLOBAL E EVENTOS PRINCIPAIS DA INTERFACE
   * ==========================================================================
   */

  function bindGlobalEvents() {
    window.addEventListener("online", () => {
      updateSyncIndicator();
      syncWithServer(true);
    });
    window.addEventListener("offline", () => updateSyncIndicator());

    // Navegação principal (Barra Inferior Mobile + Menu Lateral Desktop)
    document.querySelectorAll("[data-nav-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.navTab));
    });

    // Botão superior de Configurações & Perfil
    document.getElementById("btn-open-config").addEventListener("click", () => switchTab("config"));

    // Botões de sincronização manual
    document.getElementById("btn-sync-status").addEventListener("click", () => syncWithServer(false));
    document.getElementById("btn-sidebar-sync").addEventListener("click", () => syncWithServer(false));

    // Botão Central (+) e Ação Rápida
    const quickSheet = document.getElementById("quick-action-sheet");
    const openQuick = () => quickSheet.classList.remove("hidden");
    const closeQuick = () => quickSheet.classList.add("hidden");

    document.getElementById("btn-fab-quick").addEventListener("click", openQuick);
    document.getElementById("btn-sidebar-quick").addEventListener("click", openQuick);
    document.getElementById("btn-close-quick-sheet").addEventListener("click", closeQuick);
    quickSheet.addEventListener("click", (e) => {
      if (e.target === quickSheet) closeQuick();
    });

    document.querySelectorAll("[data-quick-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeQuick();
        const act = btn.dataset.quickAction;
        if (act === "novo_atendimento") openAtendimentoModal();
        if (act === "novo_paciente") openPacienteModal();
        if (act === "novo_plano") openPlanoModal(state.selectedPacienteId || "");
        if (act === "novo_recebimento") openRecebimentoModal(state.selectedPacienteId || "");
        if (act === "nova_despesa") openDespesaModal();
      });
    });

    // Fechar modal universal
    const appModal = document.getElementById("app-modal");
    document.getElementById("btn-close-modal").addEventListener("click", closeModal);
    appModal.addEventListener("click", (e) => {
      if (e.target === appModal) closeModal();
    });

    // Eventos Módulo 1: Dashboard
    document.querySelectorAll("[data-dash-period]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.dashPeriod = btn.dataset.dashPeriod;
        document.querySelectorAll("[data-dash-period]").forEach((b) =>
          b.classList.toggle("active", b.dataset.dashPeriod === state.dashPeriod)
        );
        renderDashboard();
      });
    });

    document.getElementById("btn-dash-ver-agenda").addEventListener("click", () => {
      state.agendaDate = todayISO();
      document.getElementById("input-agenda-date").value = state.agendaDate;
      switchTab("agenda");
    });

    document.getElementById("alert-card-evolucoes").addEventListener("click", () => {
      state.agendaFilter = "evolucao_pendente";
      state.agendaMode = "semana";
      syncAgendaControlsUI();
      switchTab("agenda");
    });

    document.getElementById("alert-card-pacotes").addEventListener("click", () => {
      state.pacFilter = "pendencia";
      syncPacientesChipsUI();
      closeProntuario();
      switchTab("pacientes");
    });

    document.getElementById("alert-card-pagamentos").addEventListener("click", () => {
      state.finTab = "recebimentos";
      syncFinSubtabsUI();
      switchTab("financeiro");
    });

    // Eventos Módulo 2: Agenda
    document.querySelectorAll("[data-agenda-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.agendaMode = btn.dataset.agendaMode;
        syncAgendaControlsUI();
        renderAgenda();
      });
    });

    document.getElementById("input-agenda-date").addEventListener("change", (e) => {
      if (e.target.value) {
        state.agendaDate = e.target.value;
        renderAgenda();
      }
    });

    document.getElementById("btn-date-today").addEventListener("click", () => {
      state.agendaDate = todayISO();
      document.getElementById("input-agenda-date").value = state.agendaDate;
      renderAgenda();
    });

    document.getElementById("btn-date-prev").addEventListener("click", () => {
      const step = state.agendaMode === "semana" ? -7 : -1;
      state.agendaDate = shiftDateISO(state.agendaDate, step);
      document.getElementById("input-agenda-date").value = state.agendaDate;
      renderAgenda();
    });

    document.getElementById("btn-date-next").addEventListener("click", () => {
      const step = state.agendaMode === "semana" ? 7 : 1;
      state.agendaDate = shiftDateISO(state.agendaDate, step);
      document.getElementById("input-agenda-date").value = state.agendaDate;
      renderAgenda();
    });

    document.getElementById("btn-new-atendimento").addEventListener("click", () => openAtendimentoModal());

    document.querySelectorAll("[data-agenda-filter]").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.agendaFilter = chip.dataset.agendaFilter;
        syncAgendaControlsUI();
        renderAgenda();
      });
    });

    // Eventos Módulo 3: Pacientes e Prontuário
    document.getElementById("input-search-paciente").addEventListener("input", (e) => {
      state.pacSearch = e.target.value.trim().toLowerCase();
      renderPacientesList();
    });

    document.getElementById("btn-new-paciente").addEventListener("click", () => openPacienteModal());

    document.querySelectorAll("[data-pac-filter]").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.pacFilter = chip.dataset.pacFilter;
        syncPacientesChipsUI();
        renderPacientesList();
      });
    });

    document.querySelectorAll("[data-pront-tab]").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        state.prontTab = tabBtn.dataset.prontTab;
        document.querySelectorAll("[data-pront-tab]").forEach((b) =>
          b.classList.toggle("active", b.dataset.prontTab === state.prontTab)
        );
        renderProntuarioTabContent();
        triggerFastReveal(document.getElementById("prontuario-tab-content"));
      });
    });

    // Eventos Módulo 4: Financeiro
    document.getElementById("input-fin-month").addEventListener("change", (e) => {
      if (e.target.value) {
        state.finMonth = e.target.value;
        renderFinanceiro();
      }
    });

    document.getElementById("btn-new-recebimento").addEventListener("click", () => openRecebimentoModal());
    document.getElementById("btn-new-despesa").addEventListener("click", () => openDespesaModal());

    document.querySelectorAll("[data-fin-tab]").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        state.finTab = tabBtn.dataset.finTab;
        syncFinSubtabsUI();
        renderFinanceiro();
        triggerFastReveal(document.getElementById("financeiro-tab-content"));
      });
    });

    // Eventos Módulo 5: Configurações
    document.querySelectorAll("[data-cfg-tab]").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        state.cfgTab = tabBtn.dataset.cfgTab;
        document.querySelectorAll("[data-cfg-tab]").forEach((b) =>
          b.classList.toggle("active", b.dataset.cfgTab === state.cfgTab)
        );
        renderConfig();
        triggerFastReveal(document.getElementById("config-tab-content"));
      });
    });
  }

  function switchTab(tabName) {
    state.activeTab = tabName;

    document.querySelectorAll(".view-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === `view-${tabName}`);
    });

    document.querySelectorAll("[data-nav-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.navTab === tabName);
    });

    const titles = {
      inicio: ["Início", APP_CONFIG.APP_SLOGAN || "Cuidado • Movimento • Qualidade de Vida"],
      agenda: ["Agenda Domiciliar", "Rotas, deslocamento e check-in rápido"],
      pacientes: ["Pacientes & Prontuários", "Fichas clínicas, anamneses, pacotes e evoluções"],
      financeiro: ["Financeiro", "Fluxo de caixa, recebimentos e despesas"],
      config: ["Configurações & Perfil", "CREFITO, chave Pix, templates e sincronização"]
    };

    const [title, sub] = titles[tabName] || ["Fisio Domiciliar", ""];
    document.getElementById("topbar-title").textContent = title;
    document.getElementById("topbar-subtitle").textContent = sub;

    renderActiveTab();
  }

  function syncAgendaControlsUI() {
    document.querySelectorAll("[data-agenda-mode]").forEach((b) =>
      b.classList.toggle("active", b.dataset.agendaMode === state.agendaMode)
    );
    document.querySelectorAll("[data-agenda-filter]").forEach((c) =>
      c.classList.toggle("active", c.dataset.agendaFilter === state.agendaFilter)
    );
  }

  function syncPacientesChipsUI() {
    document.querySelectorAll("[data-pac-filter]").forEach((c) =>
      c.classList.toggle("active", c.dataset.pacFilter === state.pacFilter)
    );
  }

  function syncFinSubtabsUI() {
    document.querySelectorAll("[data-fin-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.finTab === state.finTab)
    );
  }

  function renderAll() {
    const prof = getProfissional();
    document.getElementById("sidebar-app-name").textContent = (APP_CONFIG.SHORT_NAME || "Fisio Domiciliar").toUpperCase();
    document.getElementById("sidebar-prof-name").textContent =
      prof.crefito ? `${prof.nome} • ${prof.crefito}` : prof.nome;

    renderDashboard();
    renderAgenda();
    renderPacientesList();
    if (state.selectedPacienteId) renderProntuario();
    renderFinanceiro();
    renderConfig();
  }

  function renderActiveTab() {
    if (state.activeTab === "inicio") renderDashboard();
    if (state.activeTab === "agenda") renderAgenda();
    if (state.activeTab === "pacientes") {
      if (state.selectedPacienteId) renderProntuario();
      else renderPacientesList();
    }
    if (state.activeTab === "financeiro") renderFinanceiro();
    if (state.activeTab === "config") renderConfig();
  }

  /**
   * ==========================================================================
   * 4. MÓDULO 1: INÍCIO (DASHBOARD, ALERTAS, ROTEIRO DE HOJE E GRÁFICOS SVG)
   * ==========================================================================
   */

  function renderDashboard() {
    const [startISO, endISO, periodLabel] = getPeriodRange(state.dashPeriod);
    document.getElementById("dash-period-label").textContent = periodLabel;

    // Cálculo de Faturamento Bruto (Recebimentos pagos no período)
    const recebimentosPagos = state.tables.recebimentos.filter((r) => {
      if (r.status !== "pago" && r.status !== "parcial") return false;
      const dt = (r.data_pagamento || r.data_vencimento || "").slice(0, 10);
      return dt >= startISO && dt <= endISO;
    });
    const faturamento = recebimentosPagos.reduce(
      (acc, r) => acc + parseNum(r.valor_pago || r.valor),
      0
    );

    // Cálculo de Despesas no período
    const despesasPeriodo = state.tables.despesas.filter((d) => {
      const dt = (d.data || "").slice(0, 10);
      return dt >= startISO && dt <= endISO;
    });
    const totalDespesas = despesasPeriodo.reduce((acc, d) => acc + parseNum(d.valor), 0);
    const lucroLiquido = faturamento - totalDespesas;

    // Atendimentos Realizados vs Agendados no período
    const atendPeriodo = state.tables.atendimentos.filter((a) => {
      const dt = (a.data_hora || "").slice(0, 10);
      return dt >= startISO && dt <= endISO;
    });
    const qtdRealizados = atendPeriodo.filter((a) => a.status_agenda === "realizado").length;
    const qtdTotalAgendados = atendPeriodo.filter((a) => a.status_agenda !== "remarcado").length;

    document.getElementById("kpi-faturamento").textContent = formatBRL(faturamento);
    document.getElementById("kpi-despesas").textContent = formatBRL(totalDespesas);
    document.getElementById("kpi-lucro").textContent = formatBRL(lucroLiquido);
    document.getElementById("kpi-atendimentos").textContent = `${qtdRealizados} / ${qtdTotalAgendados}`;

    // Central de Alertas:
    // 1. Evoluções Pendentes
    const evolPendentes = state.tables.atendimentos.filter(
      (a) => a.status_agenda === "realizado" && a.status_evolucao !== "concluida"
    );
    document.getElementById("alert-evolucoes-count").textContent = evolPendentes.length;

    // 2. Pacotes Acabando (restam <= 2 sessões em planos ativos de pacote)
    const pacotesAcabando = state.tables.planos_pacotes.filter((pl) => {
      if (pl.tipo !== "pacote" || pl.status === "finalizado") return false;
      const stats = getPlanoProgress(pl);
      return stats.restantes <= 2 && stats.total > 0;
    });
    document.getElementById("alert-pacotes-count").textContent = pacotesAcabando.length;

    // 3. Pagamentos em Aberto ou Atrasados
    const hoje = todayISO();
    const pagAbertos = state.tables.recebimentos.filter((r) => r.status !== "pago");
    const somaAberta = pagAbertos.reduce(
      (acc, r) => acc + Math.max(0, parseNum(r.valor) - parseNum(r.valor_pago)),
      0
    );
    document.getElementById("alert-pagamentos-count").textContent = pagAbertos.length;
    document.getElementById("alert-pagamentos-valor").textContent =
      pagAbertos.length > 0
        ? `${formatBRL(somaAberta)} a receber`
        : "Nenhum pagamento pendente";

    // Resumo de Hoje
    const atendHoje = state.tables.atendimentos
      .filter((a) => (a.data_hora || "").slice(0, 10) === hoje)
      .sort((a, b) => (a.data_hora || "").localeCompare(b.data_hora || ""));

    const boxHoje = document.getElementById("hoje-resumo-list");
    if (atendHoje.length === 0) {
      boxHoje.innerHTML = `<div class="empty-state">Nenhum atendimento agendado para hoje (${formatDateBR(hoje)}).</div>`;
    } else {
      boxHoje.innerHTML = atendHoje.map((at) => renderAgendaCardHTML(at, true)).join("");
      bindAgendaCardActions(boxHoje);
    }

    // Gráficos SVG Offline
    renderChartFin6Months();
    renderChartAttendanceStatus(atendPeriodo);
  }

  function renderChartFin6Months() {
    const container = document.getElementById("chart-fin-6m");
    const months = getLastNMonths(6);
    const series = months.map((ym) => {
      const rec = state.tables.recebimentos
        .filter((r) => (r.status === "pago" || r.status === "parcial") && (r.data_pagamento || r.data_vencimento || "").startsWith(ym))
        .reduce((s, r) => s + parseNum(r.valor_pago || r.valor), 0);
      const desp = state.tables.despesas
        .filter((d) => (d.data || "").startsWith(ym))
        .reduce((s, d) => s + parseNum(d.valor), 0);
      return { ym, label: formatMonthShort(ym), rec, desp };
    });

    const maxVal = Math.max(100, ...series.flatMap((s) => [s.rec, s.desp]));
    const w = 360;
    const h = 175;
    const chartH = 125;
    const colW = w / series.length;

    const barsSvg = series
      .map((s, i) => {
        const xBase = i * colW + 14;
        const hRec = Math.round((s.rec / maxVal) * chartH);
        const hDesp = Math.round((s.desp / maxVal) * chartH);
        return `
          <g>
            <rect x="${xBase}" y="${140 - hRec}" width="14" height="${Math.max(2, hRec)}" rx="3" fill="#09857D">
              <title>${s.label} Entradas: ${formatBRL(s.rec)}</title>
            </rect>
            <rect x="${xBase + 17}" y="${140 - hDesp}" width="14" height="${Math.max(2, hDesp)}" rx="3" fill="#D63636">
              <title>${s.label} Saídas: ${formatBRL(s.desp)}</title>
            </rect>
            <text x="${xBase + 15}" y="160" text-anchor="middle" font-size="10" fill="#64748B">${s.label}</text>
          </g>
        `;
      })
      .join("");

    container.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" width="100%" height="175" role="img" aria-label="Gráfico financeiro 6 meses">
        <line x1="8" y1="140" x2="${w - 8}" y2="140" stroke="#CBD5E1" stroke-width="1" />
        ${barsSvg}
        <circle cx="16" cy="10" r="4" fill="#09857D" />
        <text x="24" y="14" font-size="10" fill="#334155">Faturamento</text>
        <circle cx="105" cy="10" r="4" fill="#D63636" />
        <text x="113" y="14" font-size="10" fill="#334155">Despesas</text>
      </svg>
    `;
  }

  function renderChartAttendanceStatus(list) {
    const container = document.getElementById("chart-status-atend");
    const counts = {
      Realizados: list.filter((a) => a.status_agenda === "realizado").length,
      "Agend./Confirm.": list.filter((a) => ["agendado", "confirmado", "em_deslocamento"].includes(a.status_agenda)).length,
      "Remarc./Faltas": list.filter((a) => ["remarcado", "falta"].includes(a.status_agenda)).length
    };
    const colors = ["#09857D", "#015395", "#D97706"];
    const total = Math.max(1, Object.values(counts).reduce((a, b) => a + b, 0));

    const rows = Object.entries(counts)
      .map(([label, val], idx) => {
        const pct = Math.round((val / total) * 100);
        const barW = Math.max(4, Math.round((val / total) * 210));
        const y = 32 + idx * 44;
        return `
          <g>
            <text x="10" y="${y}" font-size="11.5" font-weight="600" fill="#002146">${label} (${val})</text>
            <rect x="10" y="${y + 7}" width="210" height="12" rx="6" fill="#E2E8F0" />
            <rect x="10" y="${y + 7}" width="${barW}" height="12" rx="6" fill="${colors[idx]}" />
            <text x="230" y="${y + 17}" font-size="11" fill="#64748B">${pct}%</text>
          </g>
        `;
      })
      .join("");

    container.innerHTML = `
      <svg viewBox="0 0 280 165" width="100%" height="165" role="img" aria-label="Status dos atendimentos">
        ${rows}
      </svg>
    `;
  }

  /**
   * ==========================================================================
   * 5. MÓDULO 2: AGENDA DOMICILIAR + MODO "ATENDIMENTO RÁPIDO"
   * ==========================================================================
   */

  function renderAgenda() {
    const container = document.getElementById("agenda-list-container");
    let startD = state.agendaDate;
    let endD = state.agendaDate;

    if (state.agendaMode === "semana") {
      const bounds = getWeekBounds(state.agendaDate);
      startD = bounds.start;
      endD = bounds.end;
    }

    let items = state.tables.atendimentos.filter((a) => {
      if (state.agendaFilter === "evolucao_pendente") {
        return a.status_agenda === "realizado" && a.status_evolucao !== "concluida";
      }
      const dt = (a.data_hora || "").slice(0, 10);
      const inRange = dt >= startD && dt <= endD;
      if (!inRange) return false;
      if (state.agendaFilter !== "todos" && a.status_agenda !== state.agendaFilter) return false;
      return true;
    });

    items.sort((a, b) => (a.data_hora || "").localeCompare(b.data_hora || ""));

    if (items.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <p>Nenhum atendimento encontrado para este filtro/período.</p>
          <button type="button" class="btn btn-primary btn-sm" style="margin-top:10px" id="btn-empty-agendar">+ Agendar Atendimento</button>
        </div>
      `;
      const btnEmpty = document.getElementById("btn-empty-agendar");
      if (btnEmpty) btnEmpty.addEventListener("click", () => openAtendimentoModal());
      return;
    }

    container.innerHTML = items.map((at) => renderAgendaCardHTML(at, false)).join("");
    bindAgendaCardActions(container);
  }

  function renderAgendaCardHTML(at, compact = false) {
    const pac = findPaciente(at.paciente_id);
    const pacNome = pac ? pac.nome : "Paciente removido";
    const bairro = pac && pac.bairro ? pac.bairro : "Sem bairro";
    const dtParts = formatDateTimeParts(at.data_hora);

    // Tag visual: Avaliação, Sessão Avulsa ou Pacote (Ex: 4/10)
    let tipoLabel = "Sessão Avulsa";
    let tipoClass = "badge-avulso";
    if (at.tipo_atendimento === "avaliacao") {
      tipoLabel = "Avaliação";
      tipoClass = "badge-confirmado";
    } else if (at.plano_id) {
      const plano = state.tables.planos_pacotes.find((p) => p.id_registro === at.plano_id);
      if (plano && plano.tipo === "pacote") {
        const prog = getPlanoProgress(plano);
        const num = at.numero_sessao || prog.realizadas;
        tipoLabel = `Pacote (${num}/${prog.total})`;
        tipoClass = "badge-pacote";
      }
    }

    const evolPending =
      at.status_agenda === "realizado" && at.status_evolucao !== "concluida";

    return `
      <article class="item-card" data-atend-id="${escapeHTML(at.id_registro)}">
        <div class="item-card-top">
          <div>
            <div class="item-title">
              ${escapeHTML(dtParts.time)} • ${escapeHTML(pacNome)}
            </div>
            <div class="item-subtitle">
              ${!compact ? `${escapeHTML(dtParts.date)} • ` : ""}📍 ${escapeHTML(bairro)}
              ${pac && pac.obs_logistica ? ` • <em>${escapeHTML(pac.obs_logistica)}</em>` : ""}
            </div>
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
            <span class="badge ${tipoClass}">${escapeHTML(tipoLabel)}</span>
            <span class="badge badge-${escapeHTML(at.status_agenda || "agendado")}">${formatStatusAgenda(at.status_agenda)}</span>
            ${evolPending ? `<span class="badge badge-pendente">Evolução Pendente</span>` : ""}
          </div>
        </div>

        <div class="item-actions">
          <button type="button" class="btn btn-route btn-sm" data-act="rota" data-id="${escapeHTML(at.id_registro)}">
            🗺️ Rota
          </button>
          <button type="button" class="btn btn-whatsapp btn-sm" data-act="wa_caminho" data-id="${escapeHTML(at.id_registro)}">
            💬 A caminho
          </button>
          ${
            at.status_agenda !== "realizado"
              ? `<button type="button" class="btn btn-success btn-sm" data-act="concluir_rapido" data-id="${escapeHTML(at.id_registro)}">✓ Concluir</button>`
              : `<button type="button" class="btn btn-primary btn-sm" data-act="evoluir" data-id="${escapeHTML(at.id_registro)}">📝 ${at.status_evolucao === "concluida" ? "Ver Evolução" : "Escrever Evolução"}</button>`
          }
          <button type="button" class="btn btn-outline btn-sm" data-act="editar_atend" data-id="${escapeHTML(at.id_registro)}">
            Editar
          </button>
          ${pac ? `<button type="button" class="btn btn-outline btn-sm" data-act="abrir_pront" data-pac="${escapeHTML(pac.id_registro)}">Prontuário</button>` : ""}
        </div>
      </article>
    `;
  }

  function bindAgendaCardActions(rootEl) {
    rootEl.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.act;
        const id = btn.dataset.id;
        const atend = state.tables.atendimentos.find((a) => a.id_registro === id);
        const pac = atend ? findPaciente(atend.paciente_id) : findPaciente(btn.dataset.pac);

        if (act === "rota" && pac) {
          window.open(buildMapsUrl(pac), "_blank", "noopener");
        }
        if (act === "wa_caminho" && pac) {
          sendWhatsAppTemplate(pac, "estou_a_caminho", { minutos: "15" });
        }
        if (act === "concluir_rapido" && atend) {
          openConcluirRapidoModal(atend);
        }
        if (act === "evoluir" && atend) {
          openEvolucaoModal(atend);
        }
        if (act === "editar_atend" && atend) {
          openAtendimentoModal(atend);
        }
        if (act === "abrir_pront" && btn.dataset.pac) {
          openProntuario(btn.dataset.pac);
        }
      });
    });
  }

  /**
   * Modo "Atendimento Rápido": pergunta na hora se deseja escrever a evolução agora
   * ou deixar como pendente, além de permitir dar baixa imediata no pagamento.
   */
  function openConcluirRapidoModal(atend) {
    const pac = findPaciente(atend.paciente_id);
    const prof = getProfissional();
    const valorSugerido = parseNum(prof.valor_sessao_avulsa) || 150;

    // Verifica se há recebimento pendente vinculado a este atendimento ou plano
    const recPendente = state.tables.recebimentos.find(
      (r) =>
        r.status !== "pago" &&
        (r.atendimento_id === atend.id_registro || (atend.plano_id && r.plano_id === atend.plano_id))
    );

    openModal(
      `Concluir Atendimento • ${pac ? pac.nome : ""}`,
      `
      <div class="form-grid">
        <div class="form-group">
          <label for="qr-status">Desfecho da Sessão</label>
          <select id="qr-status" class="form-control">
            <option value="realizado" selected>Realizado com sucesso</option>
            <option value="falta">Falta do paciente</option>
          </select>
        </div>

        <div id="qr-falta-wrap" class="form-group hidden">
          <label style="display:flex;align-items:center;gap:8px">
            <input type="checkbox" id="qr-cobrar-falta" checked />
            Contabilizar/cobrar falta no pacote ou avulso
          </label>
        </div>

        <div class="card" style="background:#F8FAFC">
          <label style="display:flex;align-items:center;gap:8px;font-weight:700;cursor:pointer">
            <input type="checkbox" id="qr-pago-agora" />
            ${
              recPendente
                ? `Confirmar recebimento pendente (${formatBRL(recPendente.valor)})?`
                : `Pagamento avulso recebido agora (${formatBRL(valorSugerido)})?`
            }
          </label>
          <div id="qr-pag-fields" class="form-row-2 hidden" style="margin-top:10px">
            <div class="form-group">
              <label>Valor Recebido (R$)</label>
              <input type="number" step="0.01" id="qr-valor" class="form-control" value="${recPendente ? parseNum(recPendente.valor) : valorSugerido}" />
            </div>
            <div class="form-group">
              <label>Forma</label>
              <select id="qr-forma" class="form-control">
                ${APP_CONFIG.DOMAIN_OPTIONS.FORMAS_PAGAMENTO.map((f) => `<option value="${f}">${f}</option>`).join("")}
              </select>
            </div>
          </div>
        </div>

        <p class="muted-label">Deseja escrever a evolução clínica agora ou deixar como pendente para mais tarde?</p>

        <div class="form-grid">
          <button type="button" id="btn-qr-evoluir-agora" class="btn btn-primary btn-block">
            📝 Concluir e Escrever Evolução Agora
          </button>
          <button type="button" id="btn-qr-deixar-pendente" class="btn btn-outline btn-block">
            ⏱️ Concluir e Deixar Evolução Pendente
          </button>
        </div>
      </div>
      `
    );

    const selStatus = document.getElementById("qr-status");
    const faltaWrap = document.getElementById("qr-falta-wrap");
    selStatus.addEventListener("change", () => {
      faltaWrap.classList.toggle("hidden", selStatus.value !== "falta");
    });

    const chkPago = document.getElementById("qr-pago-agora");
    const pagFields = document.getElementById("qr-pag-fields");
    chkPago.addEventListener("change", () => {
      pagFields.classList.toggle("hidden", !chkPago.checked);
    });

    const finalize = async (openEvolutionAfter) => {
      const novoStatus = selStatus.value;
      const cobrarFalta = document.getElementById("qr-cobrar-falta").checked;

      const updatedAtend = await LocalDB.saveRecord(
        APP_CONFIG.TABLES.ATENDIMENTOS,
        {
          ...atend,
          status_agenda: novoStatus,
          cobrar_falta: novoStatus === "falta" ? cobrarFalta : false,
          status_evolucao:
            novoStatus === "falta"
              ? "concluida"
              : atend.status_evolucao === "concluida"
              ? "concluida"
              : "pendente",
          conduta_evolucao:
            novoStatus === "falta" && !atend.conduta_evolucao
              ? `Paciente ausente no atendimento domiciliar (${cobrarFalta ? "sessão contabilizada" : "sessão abonada"}).`
              : atend.conduta_evolucao
        },
        true
      );

      // Atualiza progresso do pacote se houver plano vinculado
      if (updatedAtend.plano_id) {
        await refreshPlanoCounters(updatedAtend.plano_id);
      }

      // Registra ou quita pagamento caso marcado
      if (chkPago.checked) {
        const val = parseNum(document.getElementById("qr-valor").value);
        const forma = document.getElementById("qr-forma").value;
        if (recPendente) {
          await LocalDB.saveRecord(
            APP_CONFIG.TABLES.RECEBIMENTOS,
            {
              ...recPendente,
              valor_pago: val,
              data_pagamento: todayISO(),
              forma_pagamento: forma,
              status: "pago"
            },
            true
          );
        } else {
          await LocalDB.saveRecord(
            APP_CONFIG.TABLES.RECEBIMENTOS,
            {
              paciente_id: atend.paciente_id,
              plano_id: atend.plano_id || "",
              atendimento_id: atend.id_registro,
              descricao: `Atendimento domiciliar (${formatDateBR((atend.data_hora || "").slice(0, 10))})`,
              valor: val,
              valor_pago: val,
              data_vencimento: todayISO(),
              data_pagamento: todayISO(),
              forma_pagamento: forma,
              status: "pago"
            },
            false
          );
        }
      }

      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();

      if (openEvolutionAfter && novoStatus === "realizado") {
        openEvolucaoModal(updatedAtend);
      } else {
        showToast("Atendimento concluído!", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      }
    };

    document.getElementById("btn-qr-evoluir-agora").addEventListener("click", () => finalize(true));
    document.getElementById("btn-qr-deixar-pendente").addEventListener("click", () => finalize(false));
  }

  /**
   * ==========================================================================
   * 6. MÓDULO 3: PACIENTES E PRONTUÁRIO COMPLETO (5 SUB-ABAS + PDF ALTA)
   * ==========================================================================
   */

  function renderPacientesList() {
    const container = document.getElementById("pacientes-list-container");
    const rankStatus = { ativo: 1, em_pausa: 2, encerrado: 3 };

    let list = [...state.tables.pacientes];

    // Filtro por busca (nome, bairro ou diagnóstico/patologia)
    if (state.pacSearch) {
      list = list.filter((p) => {
        const hay = `${p.nome || ""} ${p.bairro || ""} ${p.diagnostico || ""}`.toLowerCase();
        return hay.includes(state.pacSearch);
      });
    }

    // Filtro rápido por status ou pendências
    if (state.pacFilter !== "todos") {
      if (state.pacFilter === "pendencia") {
        list = list.filter((p) => pacienteHasPendencia(p.id_registro));
      } else {
        list = list.filter((p) => (p.status || "ativo") === state.pacFilter);
      }
    }

    // Regra de ordenação solicitada no escopo:
    // Ativos sempre no topo (ordem alfabética), Em Pausa no meio e Encerrados/Alta por último
    list.sort((a, b) => {
      const rA = rankStatus[a.status || "ativo"] || 1;
      const rB = rankStatus[b.status || "ativo"] || 1;
      if (rA !== rB) return rA - rB;
      return (a.nome || "").localeCompare(b.nome || "", "pt-BR");
    });

    if (list.length === 0) {
      container.innerHTML = `<div class="empty-state">Nenhum paciente encontrado. Toque em <strong>+ Paciente</strong> para cadastrar.</div>`;
      return;
    }

    container.innerHTML = list
      .map((p) => {
        const st = p.status || "ativo";
        const idade = calcAge(p.data_nascimento);
        const planoAtivo = getActivePlanoForPaciente(p.id_registro);
        const prog = planoAtivo ? getPlanoProgress(planoAtivo) : null;

        return `
          <article class="item-card ${st === "encerrado" ? "patient-encerrado" : ""}">
            <div class="item-card-top" style="cursor:pointer" data-open-pac="${escapeHTML(p.id_registro)}">
              <div style="display:flex;gap:10px;align-items:center">
                <div class="avatar-circle">${escapeHTML(getInitials(p.nome))}</div>
                <div>
                  <div class="item-title">${escapeHTML(p.nome)} ${idade ? `<span class="muted-label">(${idade} anos)</span>` : ""}</div>
                  <div class="item-subtitle">
                    📍 ${escapeHTML(p.bairro || "Bairro não informado")}
                    ${p.diagnostico ? ` • 🩺 ${escapeHTML(p.diagnostico)}` : ""}
                  </div>
                  ${
                    prog && planoAtivo.tipo === "pacote"
                      ? `<div class="item-subtitle" style="margin-top:3px">📦 ${escapeHTML(planoAtivo.nome_plano || "Pacote")}: <strong>${prog.realizadas}/${prog.total}</strong> sessões</div>`
                      : ""
                  }
                </div>
              </div>
              <span class="badge badge-${escapeHTML(st)}">${formatStatusPaciente(st)}</span>
            </div>

            <div class="item-actions">
              <button type="button" class="btn btn-primary btn-sm" data-open-pac="${escapeHTML(p.id_registro)}">
                Abrir Prontuário
              </button>
              <button type="button" class="btn btn-route btn-sm" data-pac-rota="${escapeHTML(p.id_registro)}">
                🗺️ Rota
              </button>
              <button type="button" class="btn btn-whatsapp btn-sm" data-pac-wa="${escapeHTML(p.id_registro)}">
                💬 WhatsApp
              </button>
            </div>
          </article>
        `;
      })
      .join("");

    container.querySelectorAll("[data-open-pac]").forEach((el) => {
      el.addEventListener("click", () => openProntuario(el.dataset.openPac));
    });
    container.querySelectorAll("[data-pac-rota]").forEach((el) => {
      el.addEventListener("click", () => {
        const p = findPaciente(el.dataset.pacRota);
        if (p) window.open(buildMapsUrl(p), "_blank", "noopener");
      });
    });
    container.querySelectorAll("[data-pac-wa]").forEach((el) => {
      el.addEventListener("click", () => {
        const p = findPaciente(el.dataset.pacWa);
        if (p) openWhatsAppDirect(p.telefone || p.telefone_responsavel, `Olá, ${p.nome}! Tudo bem?`);
      });
    });
  }

  function openProntuario(pacienteId) {
    state.selectedPacienteId = pacienteId;
    switchTab("pacientes");
    document.getElementById("pacientes-list-panel").classList.add("hidden");
    document.getElementById("prontuario-panel").classList.remove("hidden");
    renderProntuario();
  }

  function closeProntuario() {
    state.selectedPacienteId = null;
    document.getElementById("prontuario-panel").classList.add("hidden");
    document.getElementById("pacientes-list-panel").classList.remove("hidden");
    renderPacientesList();
  }

  function renderProntuario() {
    const pac = findPaciente(state.selectedPacienteId);
    if (!pac) {
      closeProntuario();
      return;
    }

    const st = pac.status || "ativo";
    const idade = calcAge(pac.data_nascimento);
    const header = document.getElementById("prontuario-sticky-header");

    header.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">
        <button type="button" id="btn-back-pacientes" class="btn btn-outline btn-sm">← Pacientes</button>
        <div class="btn-group-inline">
          <button type="button" id="btn-pront-edit" class="btn btn-outline btn-sm">✏️ Editar</button>
          <button type="button" id="btn-pront-status" class="btn btn-outline btn-sm">
            ${st === "ativo" ? "Dar Alta / Status" : "Reativar / Status"}
          </button>
          <button type="button" id="btn-pront-pdf" class="btn btn-primary btn-sm">📄 Relatório / PDF</button>
        </div>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div style="display:flex;align-items:center;gap:12px">
          <div class="avatar-circle">${escapeHTML(getInitials(pac.nome))}</div>
          <div>
            <h2 style="font-size:17px;font-weight:800">${escapeHTML(pac.nome)}</h2>
            <p class="item-subtitle">
              ${idade ? `${idade} anos • ` : ""}
              ${escapeHTML(pac.diagnostico || "Diagnóstico não informado")}
            </p>
          </div>
        </div>
        <div class="btn-group-inline">
          <span class="badge badge-${escapeHTML(st)}">${formatStatusPaciente(st)}</span>
          <button type="button" id="btn-pront-wa" class="btn btn-whatsapp btn-sm">💬 WhatsApp</button>
          <button type="button" id="btn-pront-rota" class="btn btn-route btn-sm">🗺️ Rota</button>
        </div>
      </div>
    `;

    document.getElementById("btn-back-pacientes").addEventListener("click", closeProntuario);
    document.getElementById("btn-pront-edit").addEventListener("click", () => openPacienteModal(pac));
    document.getElementById("btn-pront-status").addEventListener("click", () => openStatusPacienteModal(pac));
    document.getElementById("btn-pront-pdf").addEventListener("click", () => openRelatorioAltaModal(pac));
    document.getElementById("btn-pront-wa").addEventListener("click", () =>
      openWhatsAppDirect(pac.telefone || pac.telefone_responsavel, `Olá, ${pac.nome}!`)
    );
    document.getElementById("btn-pront-rota").addEventListener("click", () =>
      window.open(buildMapsUrl(pac), "_blank", "noopener")
    );

    renderProntuarioTabContent();
  }

  function renderProntuarioTabContent() {
    const pac = findPaciente(state.selectedPacienteId);
    if (!pac) return;
    const box = document.getElementById("prontuario-tab-content");

    // 1. Sub-aba Resumo / Dados Cadastrais & Logísticos
    if (state.prontTab === "resumo") {
      const planoAtivo = getActivePlanoForPaciente(pac.id_registro);
      const prog = planoAtivo ? getPlanoProgress(planoAtivo) : null;

      box.innerHTML = `
        <div class="stack-list">
          ${
            planoAtivo
              ? `
            <div class="card">
              <div class="section-header-inline">
                <h3 class="card-title" style="margin:0">Plano Vigente: ${escapeHTML(planoAtivo.nome_plano)}</h3>
                <span class="badge badge-pacote">${prog.realizadas} de ${prog.total} realizadas</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width:${prog.percent}%"></div>
              </div>
              <p class="item-subtitle">${prog.restantes} sessões restantes • Valor total: ${formatBRL(planoAtivo.valor_total)}</p>
            </div>`
              : ""
          }

          <div class="card">
            <h3 class="card-title">Logística Domiciliar &amp; Endereço</h3>
            <p><strong>Endereço:</strong> ${escapeHTML(pac.endereco_completo || `${pac.rua || ""}, ${pac.numero || ""} - ${pac.bairro || ""}, ${pac.cidade || ""}`)}</p>
            ${pac.ponto_referencia ? `<p><strong>Referência:</strong> ${escapeHTML(pac.ponto_referencia)}</p>` : ""}
            ${pac.obs_logistica ? `<p><strong>Observações Logísticas:</strong> ${escapeHTML(pac.obs_logistica)}</p>` : ""}
            ${pac.distancia_km ? `<p><strong>Distância estimada:</strong> ${escapeHTML(pac.distancia_km)} km</p>` : ""}
          </div>

          <div class="card">
            <h3 class="card-title">Contatos &amp; Familiar Responsável</h3>
            <p><strong>WhatsApp Paciente:</strong> ${escapeHTML(pac.telefone || "-")}</p>
            <p><strong>Responsável / Emergência:</strong> ${escapeHTML(pac.nome_responsavel || "-")} ${pac.parentesco_responsavel ? `(${escapeHTML(pac.parentesco_responsavel)})` : ""}</p>
            <p><strong>Telefone Responsável:</strong> ${escapeHTML(pac.telefone_responsavel || "-")}</p>
            ${pac.telefone_responsavel ? `<button type="button" class="btn btn-whatsapp btn-sm" style="margin-top:8px" id="btn-wa-resp">💬 Chamar Responsável</button>` : ""}
          </div>

          <div class="card">
            <h3 class="card-title">Resumo Clínico Base</h3>
            <p><strong>Diagnóstico / Queixa:</strong> ${escapeHTML(pac.diagnostico || "-")}</p>
            <p><strong>Médico Responsável:</strong> ${escapeHTML(pac.medico_responsavel || "-")}</p>
            <p><strong>Comorbidades:</strong> ${escapeHTML(pac.comorbidades || "Nenhuma informada")}</p>
            <p><strong>Alergias:</strong> ${escapeHTML(pac.alergias || "Nega alergias")}</p>
            <p><strong>CPF:</strong> ${escapeHTML(pac.cpf || "-")} • <strong>Profissão:</strong> ${escapeHTML(pac.profissao || "-")}</p>
          </div>
        </div>
      `;

      const btnResp = document.getElementById("btn-wa-resp");
      if (btnResp) {
        btnResp.addEventListener("click", () =>
          openWhatsAppDirect(pac.telefone_responsavel, `Olá, ${pac.nome_responsavel || ""}! Tudo bem?`)
        );
      }
      return;
    }

    // 2. Sub-aba Anamnese & Avaliações + Anexos (Exames, Laudos, Termos)
    if (state.prontTab === "anamnese") {
      const anamneses = state.tables.anamneses
        .filter((a) => a.paciente_id === pac.id_registro)
        .sort((a, b) => (b.data || "").localeCompare(a.data || ""));

      const anexos = state.tables.anexos_paciente
        .filter((x) => x.paciente_id === pac.id_registro)
        .sort((a, b) => (b.data_upload || "").localeCompare(a.data_upload || ""));

      box.innerHTML = `
        <div class="section-header-inline">
          <h3 class="section-title" style="margin:0">Avaliações &amp; Reavaliações</h3>
          <button type="button" id="btn-new-anamnese" class="btn btn-primary btn-sm">+ Nova Avaliação</button>
        </div>
        <div class="stack-list">
          ${
            anamneses.length === 0
              ? `<div class="empty-state">Nenhuma anamnese ou avaliação registrada ainda.</div>`
              : anamneses
                  .map(
                    (an) => `
                <div class="item-card">
                  <div class="item-card-top">
                    <div>
                      <div class="item-title">${escapeHTML(an.tipo_avaliacao || "Avaliação Inicial")} • ${formatDateBR(an.data)}</div>
                      <div class="item-subtitle">EVA Inicial: <strong>${escapeHTML(an.eva_inicial ?? "-")}/10</strong> • PA: ${escapeHTML(an.pa_basal || "-")} • SpO2: ${escapeHTML(an.spo2_basal || "-")}</div>
                    </div>
                    <button type="button" class="btn btn-outline btn-sm" data-edit-anam="${escapeHTML(an.id_registro)}">Editar</button>
                  </div>
                  <p><strong>Queixa Principal:</strong> ${escapeHTML(an.queixa_principal || "-")}</p>
                  ${an.hma ? `<p><strong>HMA:</strong> ${escapeHTML(an.hma)}</p>` : ""}
                  ${an.medicacoes ? `<p><strong>Medicações:</strong> ${escapeHTML(an.medicacoes)}</p>` : ""}
                  ${an.objetivos ? `<p><strong>Objetivos:</strong> ${escapeHTML(an.objetivos)}</p>` : ""}
                </div>
              `
                  )
                  .join("")
          }
        </div>

        <div class="section-header-inline" style="margin-top:20px">
          <h3 class="section-title" style="margin:0">Anexos (Exames, Laudos e Termos)</h3>
          <button type="button" id="btn-new-anexo" class="btn btn-outline btn-sm">📎 Anexar Foto / PDF</button>
        </div>
        <div class="stack-list">
          ${
            anexos.length === 0
              ? `<div class="empty-state">Nenhum exame ou documento anexado.</div>`
              : anexos
                  .map(
                    (ax) => `
                <div class="item-card">
                  <div class="item-card-top">
                    <div>
                      <div class="item-title">${escapeHTML(ax.titulo || "Documento")}</div>
                      <div class="item-subtitle">${escapeHTML(ax.tipo || "exame").toUpperCase()} • ${formatDateBR((ax.data_upload || "").slice(0, 10))}</div>
                    </div>
                    <div class="btn-group-inline">
                      ${
                        ax.anexo_url || ax.arquivo_url
                          ? `<a href="${escapeHTML(ax.anexo_url || ax.arquivo_url)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm">Abrir</a>`
                          : `<span class="badge badge-pendente">Aguardando Upload</span>`
                      }
                    </div>
                  </div>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      `;

      document.getElementById("btn-new-anamnese").addEventListener("click", () => openAnamneseModal(pac.id_registro));
      document.getElementById("btn-new-anexo").addEventListener("click", () => openAnexoModal(pac.id_registro));
      box.querySelectorAll("[data-edit-anam]").forEach((b) => {
        b.addEventListener("click", () => {
          const found = state.tables.anamneses.find((x) => x.id_registro === b.dataset.editAnam);
          if (found) openAnamneseModal(pac.id_registro, found);
        });
      });
      return;
    }

    // 3. Sub-aba Atendimentos & Evoluções (Timeline Cronológica)
    if (state.prontTab === "evolucoes") {
      const sessoes = state.tables.atendimentos
        .filter((a) => a.paciente_id === pac.id_registro)
        .sort((a, b) => (b.data_hora || "").localeCompare(a.data_hora || ""));

      box.innerHTML = `
        <div class="section-header-inline">
          <h3 class="section-title" style="margin:0">Linha do Tempo de Sessões (${sessoes.length})</h3>
          <button type="button" id="btn-pront-nova-sessao" class="btn btn-primary btn-sm">+ Nova Sessão</button>
        </div>
        <div class="stack-list">
          ${
            sessoes.length === 0
              ? `<div class="empty-state">Nenhuma sessão registrada para este paciente.</div>`
              : sessoes
                  .map((s) => {
                    const dt = formatDateTimeParts(s.data_hora);
                    const pendente = s.status_agenda === "realizado" && s.status_evolucao !== "concluida";
                    return `
                    <div class="item-card">
                      <div class="item-card-top">
                        <div>
                          <div class="item-title">${dt.date} às ${dt.time}</div>
                          <div class="item-subtitle">
                            PA: ${escapeHTML(s.pa || "-")} • FC: ${escapeHTML(s.fc || "-")} bpm • SpO2: ${escapeHTML(s.spo2 || "-")}% • EVA Pós: ${escapeHTML(s.eva_pos ?? "-")}/10
                          </div>
                        </div>
                        <div style="display:flex;gap:5px;flex-wrap:wrap">
                          <span class="badge badge-${escapeHTML(s.status_agenda)}">${formatStatusAgenda(s.status_agenda)}</span>
                          <span class="badge ${pendente ? "badge-pendente" : "badge-concluida"}">
                            ${pendente ? "Evolução Pendente" : "Evoluída"}
                          </span>
                        </div>
                      </div>
                      ${s.conduta_evolucao ? `<p style="font-size:13.5px">${escapeHTML(s.conduta_evolucao)}</p>` : ""}
                      <div class="item-actions">
                        <button type="button" class="btn btn-primary btn-sm" data-evol-id="${escapeHTML(s.id_registro)}">
                          📝 ${pendente ? "Preencher Evolução" : "Editar Evolução"}
                        </button>
                        ${
                          s.conduta_evolucao
                            ? `<button type="button" class="btn btn-whatsapp btn-sm" data-evol-wa="${escapeHTML(s.id_registro)}">💬 Mandar Resumo à Família</button>`
                            : ""
                        }
                      </div>
                    </div>
                  `;
                  })
                  .join("")
          }
        </div>
      `;

      document.getElementById("btn-pront-nova-sessao").addEventListener("click", () =>
        openAtendimentoModal(null, pac.id_registro)
      );
      box.querySelectorAll("[data-evol-id]").forEach((b) => {
        b.addEventListener("click", () => {
          const s = state.tables.atendimentos.find((x) => x.id_registro === b.dataset.evolId);
          if (s) openEvolucaoModal(s);
        });
      });
      box.querySelectorAll("[data-evol-wa]").forEach((b) => {
        b.addEventListener("click", () => {
          const s = state.tables.atendimentos.find((x) => x.id_registro === b.dataset.evolWa);
          if (!s) return;
          const dt = formatDateTimeParts(s.data_hora);
          const texto =
            s.resumo_whatsapp ||
            `Olá! Resumo do atendimento de fisioterapia de ${pac.nome} em ${dt.date}: ${s.conduta_evolucao}`;
          openWhatsAppDirect(pac.telefone_responsavel || pac.telefone, texto);
        });
      });
      return;
    }

    // 4. Sub-aba Planos / Pacotes
    if (state.prontTab === "planos") {
      const planos = state.tables.planos_pacotes
        .filter((pl) => pl.paciente_id === pac.id_registro)
        .sort((a, b) => (b.data_inicio || "").localeCompare(a.data_inicio || ""));

      box.innerHTML = `
        <div class="section-header-inline">
          <h3 class="section-title" style="margin:0">Planos &amp; Pacotes</h3>
          <button type="button" id="btn-pront-novo-plano" class="btn btn-primary btn-sm">+ Novo Pacote / Plano</button>
        </div>
        <div class="stack-list">
          ${
            planos.length === 0
              ? `<div class="empty-state">Nenhum pacote cadastrado para este paciente.</div>`
              : planos
                  .map((pl) => {
                    const prog = getPlanoProgress(pl);
                    return `
                    <div class="item-card">
                      <div class="item-card-top">
                        <div>
                          <div class="item-title">${escapeHTML(pl.nome_plano || "Pacote")}</div>
                          <div class="item-subtitle">
                            Início: ${formatDateBR(pl.data_inicio)} • Total: ${formatBRL(pl.valor_total)} (${formatBRL(pl.valor_unitario)}/sessão)
                          </div>
                        </div>
                        <span class="badge ${pl.status === "finalizado" ? "badge-encerrado" : "badge-ativo"}">
                          ${pl.status === "finalizado" ? "Finalizado" : "Em Andamento"}
                        </span>
                      </div>
                      <div class="progress-track">
                        <div class="progress-fill" style="width:${prog.percent}%"></div>
                      </div>
                      <div class="item-subtitle">
                        <strong>${prog.realizadas} de ${prog.total}</strong> realizadas | <strong>${prog.restantes}</strong> restantes
                      </div>
                      <div class="item-actions">
                        <button type="button" class="btn btn-outline btn-sm" data-edit-plano="${escapeHTML(pl.id_registro)}">Editar</button>
                      </div>
                    </div>
                  `;
                  })
                  .join("")
          }
        </div>
      `;

      document.getElementById("btn-pront-novo-plano").addEventListener("click", () =>
        openPlanoModal(pac.id_registro)
      );
      box.querySelectorAll("[data-edit-plano]").forEach((b) => {
        b.addEventListener("click", () => {
          const pl = state.tables.planos_pacotes.find((x) => x.id_registro === b.dataset.editPlano);
          if (pl) openPlanoModal(pac.id_registro, pl);
        });
      });
      return;
    }

    // 5. Sub-aba Financeiro do Paciente & Emissão de Recibo com CREFITO
    if (state.prontTab === "financeiro") {
      const recs = state.tables.recebimentos
        .filter((r) => r.paciente_id === pac.id_registro)
        .sort((a, b) => (b.data_vencimento || "").localeCompare(a.data_vencimento || ""));

      box.innerHTML = `
        <div class="section-header-inline">
          <h3 class="section-title" style="margin:0">Pagamentos &amp; Recibos</h3>
          <button type="button" id="btn-pront-novo-rec" class="btn btn-primary btn-sm">+ Lançar Pagamento</button>
        </div>
        <div class="stack-list">
          ${
            recs.length === 0
              ? `<div class="empty-state">Nenhum lançamento financeiro vinculado a este paciente.</div>`
              : recs.map((r) => renderRecebimentoCardHTML(r, false)).join("")
          }
        </div>
      `;

      document.getElementById("btn-pront-novo-rec").addEventListener("click", () =>
        openRecebimentoModal(pac.id_registro)
      );
      bindRecebimentoActions(box);
    }
  }

  /**
   * ==========================================================================
   * 7. MÓDULO 4: FINANCEIRO (VISÃO GERAL, RECEBIMENTOS, DESPESAS E IA)
   * ==========================================================================
   */

  function renderFinanceiro() {
    const box = document.getElementById("financeiro-tab-content");
    const ym = state.finMonth;

    const recsMes = state.tables.recebimentos.filter((r) =>
      (r.data_pagamento || r.data_vencimento || "").startsWith(ym)
    );
    const despsMes = state.tables.despesas.filter((d) => (d.data || "").startsWith(ym));

    const entradasPagas = recsMes
      .filter((r) => r.status === "pago" || r.status === "parcial")
      .reduce((s, r) => s + parseNum(r.valor_pago || r.valor), 0);
    const entradasPendentes = recsMes
      .filter((r) => r.status !== "pago")
      .reduce((s, r) => s + Math.max(0, parseNum(r.valor) - parseNum(r.valor_pago)), 0);
    const saidasTotal = despsMes.reduce((s, d) => s + parseNum(d.valor), 0);
    const saldo = entradasPagas - saidasTotal;

    const sessoesRealizadasMes = state.tables.atendimentos.filter(
      (a) => a.status_agenda === "realizado" && (a.data_hora || "").startsWith(ym)
    ).length;
    const ticketMedio = sessoesRealizadasMes > 0 ? entradasPagas / sessoesRealizadasMes : 0;

    if (state.finTab === "visao_geral") {
      box.innerHTML = `
        <div class="kpi-grid">
          <div class="kpi-card kpi-income">
            <span class="kpi-label">Entradas Recebidas</span>
            <strong class="kpi-value">${formatBRL(entradasPagas)}</strong>
            <span class="kpi-sub">Em aberto no mês: ${formatBRL(entradasPendentes)}</span>
          </div>
          <div class="kpi-card kpi-expense">
            <span class="kpi-label">Saídas / Despesas</span>
            <strong class="kpi-value">${formatBRL(saidasTotal)}</strong>
            <span class="kpi-sub">${despsMes.length} lançamentos</span>
          </div>
          <div class="kpi-card kpi-profit">
            <span class="kpi-label">Saldo Líquido</span>
            <strong class="kpi-value">${formatBRL(saldo)}</strong>
            <span class="kpi-sub">Caixa de ${formatMonthShort(ym)}</span>
          </div>
          <div class="kpi-card kpi-sessions">
            <span class="kpi-label">Ticket Médio / Sessão</span>
            <strong class="kpi-value">${formatBRL(ticketMedio)}</strong>
            <span class="kpi-sub">${sessoesRealizadasMes} sessões realizadas</span>
          </div>
        </div>

        <div class="card" style="margin-top:16px">
          <div class="section-header-inline">
            <h3 class="card-title" style="margin:0">✨ Diagnóstico Financeiro com IA</h3>
            <button type="button" id="btn-ia-financeiro" class="btn btn-outline btn-sm">Analisar Mês</button>
          </div>
          <div id="ia-financeiro-result" class="item-subtitle">
            Toque em "Analisar Mês" para gerar indicadores de margem, peso do deslocamento e recomendações.
          </div>
        </div>
      `;

      document.getElementById("btn-ia-financeiro").addEventListener("click", async (e) => {
        const out = document.getElementById("ia-financeiro-result");
        if (!isBackendConfigured() || !navigator.onLine) {
          out.innerHTML = "Conecte-se à internet com o Code.gs publicado para consultar a IA.";
          return;
        }
        e.target.disabled = true;
        out.textContent = "Analisando fluxo de caixa com IA...";
        try {
          const res = await postToAppsScript({
            action: "ia_analisar",
            tipo: "financeiro",
            model: APP_CONFIG.GROQ_MODEL,
            dados: { mes: ym, entradasPagas, entradasPendentes, saidasTotal, ticketMedio, despesas: despsMes }
          });
          const an = (res && res.analysis) || {};
          out.innerHTML = `
            <p style="color:#0F172A;margin-bottom:6px"><strong>Resumo:</strong> ${escapeHTML(an.resumo_executivo || "Análise concluída.")}</p>
            ${
              Array.isArray(an.recomendacoes_praticas)
                ? `<ul style="padding-left:18px;color:#334155">${an.recomendacoes_praticas.map((i) => `<li>${escapeHTML(i)}</li>`).join("")}</ul>`
                : ""
            }
          `;
        } catch (err) {
          out.textContent = "Erro ao consultar IA: " + err.message;
        } finally {
          e.target.disabled = false;
        }
      });
      return;
    }

    if (state.finTab === "recebimentos") {
      const sorted = [...recsMes].sort((a, b) =>
        (b.data_vencimento || "").localeCompare(a.data_vencimento || "")
      );
      box.innerHTML =
        sorted.length === 0
          ? `<div class="empty-state">Nenhum recebimento registrado neste mês.</div>`
          : `<div class="stack-list">${sorted.map((r) => renderRecebimentoCardHTML(r, true)).join("")}</div>`;
      bindRecebimentoActions(box);
      return;
    }

    if (state.finTab === "despesas") {
      const sorted = [...despsMes].sort((a, b) => (b.data || "").localeCompare(a.data || ""));
      box.innerHTML =
        sorted.length === 0
          ? `<div class="empty-state">Nenhuma despesa registrada neste mês.</div>`
          : `<div class="stack-list">
              ${sorted
                .map(
                  (d) => `
                <div class="item-card">
                  <div class="item-card-top">
                    <div>
                      <div class="item-title">${escapeHTML(d.descricao || "Despesa")} • ${formatBRL(d.valor)}</div>
                      <div class="item-subtitle">
                        ${formatDateBR(d.data)} • ${escapeHTML((d.categoria || "").toUpperCase())}
                        ${d.km_rodados ? ` • 🚗 ${escapeHTML(d.km_rodados)} km` : ""}
                        ${String(d.recorrente) === "true" ? " • 🔄 Recorrente" : ""}
                      </div>
                    </div>
                    <div class="btn-group-inline">
                      ${
                        d.anexo_url
                          ? `<a href="${escapeHTML(d.anexo_url)}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">📎 Nota</a>`
                          : ""
                      }
                      <button type="button" class="btn btn-outline btn-sm" data-edit-desp="${escapeHTML(d.id_registro)}">Editar</button>
                    </div>
                  </div>
                </div>
              `
                )
                .join("")}
            </div>`;

      box.querySelectorAll("[data-edit-desp]").forEach((b) => {
        b.addEventListener("click", () => {
          const found = state.tables.despesas.find((x) => x.id_registro === b.dataset.editDesp);
          if (found) openDespesaModal(found);
        });
      });
    }
  }

  function renderRecebimentoCardHTML(r, showPacienteName = true) {
    const pac = findPaciente(r.paciente_id);
    const hoje = todayISO();
    let displayStatus = r.status || "pendente";
    if (displayStatus !== "pago" && r.data_vencimento && r.data_vencimento < hoje) {
      displayStatus = "atrasado";
    }

    return `
      <div class="item-card">
        <div class="item-card-top">
          <div>
            <div class="item-title">
              ${showPacienteName && pac ? `${escapeHTML(pac.nome)} • ` : ""}${formatBRL(r.valor)}
            </div>
            <div class="item-subtitle">
              ${escapeHTML(r.descricao || "Atendimento / Pacote")} • Venc: ${formatDateBR(r.data_vencimento)}
              ${r.forma_pagamento ? ` • ${escapeHTML(r.forma_pagamento)}` : ""}
            </div>
          </div>
          <span class="badge badge-${escapeHTML(displayStatus)}">${displayStatus.toUpperCase()}</span>
        </div>
        <div class="item-actions">
          ${
            r.status !== "pago"
              ? `<button type="button" class="btn btn-success btn-sm" data-rec-pay="${escapeHTML(r.id_registro)}">✓ Marcar Pago</button>
                 <button type="button" class="btn btn-whatsapp btn-sm" data-rec-cobrar="${escapeHTML(r.id_registro)}">💬 Cobrar Pix</button>`
              : `<button type="button" class="btn btn-primary btn-sm" data-rec-recibo="${escapeHTML(r.id_registro)}">🧾 Recibo PDF</button>`
          }
          <button type="button" class="btn btn-outline btn-sm" data-rec-edit="${escapeHTML(r.id_registro)}">Editar</button>
        </div>
      </div>
    `;
  }

  function bindRecebimentoActions(rootEl) {
    rootEl.querySelectorAll("[data-rec-pay]").forEach((b) => {
      b.addEventListener("click", async () => {
        const rec = state.tables.recebimentos.find((x) => x.id_registro === b.dataset.recPay);
        if (!rec) return;
        await LocalDB.saveRecord(
          APP_CONFIG.TABLES.RECEBIMENTOS,
          {
            ...rec,
            valor_pago: rec.valor,
            data_pagamento: todayISO(),
            status: "pago"
          },
          true
        );
        await reloadStateFromLocalDB();
        renderAll();
        updateSyncIndicator();
        showToast("Pagamento confirmado!", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      });
    });

    rootEl.querySelectorAll("[data-rec-cobrar]").forEach((b) => {
      b.addEventListener("click", () => {
        const rec = state.tables.recebimentos.find((x) => x.id_registro === b.dataset.recCobrar);
        const pac = rec ? findPaciente(rec.paciente_id) : null;
        if (!pac) return;
        const prof = getProfissional();
        sendWhatsAppTemplate(pac, "lembrete_pix", {
          valor: parseNum(rec.valor).toFixed(2).replace(".", ","),
          chave_pix: prof.chave_pix || "solicite por aqui"
        });
      });
    });

    rootEl.querySelectorAll("[data-rec-recibo]").forEach((b) => {
      b.addEventListener("click", () => {
        const rec = state.tables.recebimentos.find((x) => x.id_registro === b.dataset.recRecibo);
        if (rec) openReciboPDFModal(rec);
      });
    });

    rootEl.querySelectorAll("[data-rec-edit]").forEach((b) => {
      b.addEventListener("click", () => {
        const rec = state.tables.recebimentos.find((x) => x.id_registro === b.dataset.recEdit);
        if (rec) openRecebimentoModal(rec.paciente_id, rec);
      });
    });
  }

  /**
   * ==========================================================================
   * 8. MÓDULO 5: CONFIGURAÇÕES, PERFIL PROFISSIONAL, PIX E TEMPLATES
   * ==========================================================================
   */

  function renderConfig() {
    const box = document.getElementById("config-tab-content");
    const prof = getProfissional();

    if (state.cfgTab === "perfil") {
      box.innerHTML = `
        <form id="form-cfg-perfil" class="card form-grid">
          <h3 class="card-title">Identificação Profissional (Recibos e Relatórios CREFITO)</h3>
          <div class="form-row-2">
            <div class="form-group">
              <label>Nome Completo</label>
              <input type="text" name="nome" class="form-control" value="${escapeHTML(prof.nome || "")}" required />
            </div>
            <div class="form-group">
              <label>Número do CREFITO</label>
              <input type="text" name="crefito" class="form-control" placeholder="Ex: CREFITO-15 123456-F" value="${escapeHTML(prof.crefito || "")}" />
            </div>
          </div>
          <div class="form-row-2">
            <div class="form-group">
              <label>Especialidade</label>
              <input type="text" name="especialidade" class="form-control" value="${escapeHTML(prof.especialidade || "Fisioterapia Domiciliar")}" />
            </div>
            <div class="form-group">
              <label>Telefone / WhatsApp Profissional</label>
              <input type="tel" name="telefone" class="form-control" value="${escapeHTML(prof.telefone || "")}" />
            </div>
          </div>
          <div class="form-row-2">
            <div class="form-group">
              <label>Chave Pix (para cobranças e recibos)</label>
              <input type="text" name="chave_pix" class="form-control" value="${escapeHTML(prof.chave_pix || "")}" />
            </div>
            <div class="form-group">
              <label>Tipo de Chave Pix</label>
              <input type="text" name="tipo_chave_pix" class="form-control" value="${escapeHTML(prof.tipo_chave_pix || "CPF/Celular")}" />
            </div>
          </div>
          <div class="form-group">
            <label>Assinatura Digital do Profissional (Imagem PNG/JPG)</label>
            <input type="file" id="cfg-assinatura-file" accept="image/*" class="form-control" />
            ${prof.assinatura_url ? `<img src="${escapeHTML(prof.assinatura_url)}" alt="Assinatura" style="max-height:60px;margin-top:6px;object-fit:contain" />` : ""}
          </div>
          <button type="submit" class="btn btn-primary">Salvar Dados Profissionais</button>
        </form>
      `;

      document.getElementById("form-cfg-perfil").addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const fileInput = document.getElementById("cfg-assinatura-file");
        let pendingFile = null;
        let previewLocal = prof.assinatura_url || "";

        if (fileInput.files && fileInput.files[0]) {
          const comp = await compressOrReadAttachment(fileInput.files[0]);
          previewLocal = comp.base64;
          pendingFile = {
            ...comp,
            urlField: "assinatura_url",
            idField: "assinatura_drive_id"
          };
        }

        await LocalDB.saveRecord(
          APP_CONFIG.TABLES.PROFISSIONAL,
          {
            ...prof,
            id_registro: prof.id_registro || "PROF-PERFIL-001",
            nome: fd.get("nome"),
            crefito: fd.get("crefito"),
            especialidade: fd.get("especialidade"),
            telefone: fd.get("telefone"),
            chave_pix: fd.get("chave_pix"),
            tipo_chave_pix: fd.get("tipo_chave_pix"),
            assinatura_url: previewLocal
          },
          true,
          pendingFile
        );

        await reloadStateFromLocalDB();
        renderAll();
        updateSyncIndicator();
        showToast("Perfil profissional salvo!", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      });
      return;
    }

    if (state.cfgTab === "atendimento") {
      box.innerHTML = `
        <form id="form-cfg-atend" class="card form-grid">
          <h3 class="card-title">Valores e Duração Padrão</h3>
          <div class="form-row-3">
            <div class="form-group">
              <label>Sessão Avulsa (R$)</label>
              <input type="number" step="0.01" name="valor_sessao_avulsa" class="form-control" value="${parseNum(prof.valor_sessao_avulsa) || 150}" />
            </div>
            <div class="form-group">
              <label>Duração Padrão (min)</label>
              <input type="number" name="duracao_padrao_min" class="form-control" value="${parseNum(prof.duracao_padrao_min) || 50}" />
            </div>
            <div class="form-group">
              <label>Custo Médio / KM (R$)</label>
              <input type="number" step="0.01" name="custo_km_padrao" class="form-control" value="${parseNum(prof.custo_km_padrao) || 1.5}" />
            </div>
          </div>
          <button type="submit" class="btn btn-primary">Salvar Padrões</button>
        </form>
      `;

      document.getElementById("form-cfg-atend").addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        await LocalDB.saveRecord(
          APP_CONFIG.TABLES.PROFISSIONAL,
          {
            ...prof,
            id_registro: prof.id_registro || "PROF-PERFIL-001",
            valor_sessao_avulsa: parseNum(fd.get("valor_sessao_avulsa")),
            duracao_padrao_min: parseNum(fd.get("duracao_padrao_min")),
            custo_km_padrao: parseNum(fd.get("custo_km_padrao"))
          },
          true
        );
        await reloadStateFromLocalDB();
        showToast("Configurações de atendimento atualizadas!", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      });
      return;
    }

    if (state.cfgTab === "whatsapp" || state.cfgTab === "condutas") {
      const tipoAlvo = state.cfgTab === "whatsapp" ? "whatsapp" : "conduta_evolucao";
      const list = state.tables.templates_config.filter((t) => t.tipo_template === tipoAlvo);

      box.innerHTML = `
        <div class="section-header-inline">
          <h3 class="section-title" style="margin:0">
            ${tipoAlvo === "whatsapp" ? "Mensagens Rápidas de WhatsApp" : "Atalhos de Evolução / Conduta"}
          </h3>
          <button type="button" id="btn-new-tpl" class="btn btn-primary btn-sm">+ Novo Modelo</button>
        </div>
        <div class="stack-list">
          ${list
            .map(
              (t) => `
            <div class="item-card">
              <div class="item-card-top">
                <strong>${escapeHTML(t.titulo)}</strong>
                <button type="button" class="btn btn-outline btn-sm" data-edit-tpl="${escapeHTML(t.id_registro)}">Editar</button>
              </div>
              <p class="item-subtitle">${escapeHTML(t.conteudo)}</p>
            </div>
          `
            )
            .join("")}
        </div>
      `;

      document.getElementById("btn-new-tpl").addEventListener("click", () => openTemplateModal(tipoAlvo));
      box.querySelectorAll("[data-edit-tpl]").forEach((b) => {
        b.addEventListener("click", () => {
          const tpl = state.tables.templates_config.find((x) => x.id_registro === b.dataset.editTpl);
          if (tpl) openTemplateModal(tipoAlvo, tpl);
        });
      });
      return;
    }

    if (state.cfgTab === "sistema") {
      LocalDB.countPendingTotal().then((pending) => {
        box.innerHTML = `
          <div class="card stack-list">
            <h3 class="card-title">Status da Arquitetura Offline-First &amp; Planilha</h3>
            <p><strong>Versão do App:</strong> ${escapeHTML(APP_CONFIG.APP_VERSION)}</p>
            <p><strong>Planilha Google Sheets (ID):</strong> <code>${escapeHTML(APP_CONFIG.SPREADSHEET_ID)}</code></p>
            <p><strong>Pasta Google Drive / Logo (ID):</strong> <code>${escapeHTML(APP_CONFIG.DRIVE_UPLOAD_FOLDER_ID)}</code></p>
            <p><strong>Itens na Fila Offline Local:</strong> ${pending} registro(s)/arquivo(s)</p>
            <div class="btn-group-inline">
              <button type="button" id="btn-cfg-force-sync" class="btn btn-primary">🔄 Sincronizar Agora</button>
            </div>
          </div>
        `;
        const btnForce = document.getElementById("btn-cfg-force-sync");
        if (btnForce) btnForce.addEventListener("click", () => syncWithServer(false));
      });
    }
  }

  /**
   * ==========================================================================
   * 9. MODAIS DE FORMULÁRIOS CRUD, ASSINATURA NO CANVAS, IA E PDF
   * ==========================================================================
   */

  function openModal(title, bodyHTML) {
    document.getElementById("app-modal-title").textContent = title;
    document.getElementById("app-modal-body").innerHTML = bodyHTML;
    document.getElementById("app-modal").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("app-modal").classList.add("hidden");
    document.getElementById("app-modal-body").innerHTML = "";
  }

  /**
   * Modal Cadastro / Edição de Paciente (com captura automática de GPS e IA opcional).
   */
  function openPacienteModal(existing = null) {
    const p = existing || {};
    openModal(
      existing ? `Editar Paciente • ${p.nome}` : "Novo Paciente Domiciliar",
      `
      <form id="form-paciente" class="form-grid">
        <div class="form-group">
          <label>Nome Completo *</label>
          <input type="text" name="nome" class="form-control" value="${escapeHTML(p.nome || "")}" required />
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label>Nascimento</label>
            <input type="date" name="data_nascimento" class="form-control" value="${escapeHTML((p.data_nascimento || "").slice(0, 10))}" />
          </div>
          <div class="form-group">
            <label>CPF</label>
            <input type="text" name="cpf" class="form-control" value="${escapeHTML(p.cpf || "")}" />
          </div>
          <div class="form-group">
            <label>Status</label>
            <select name="status" class="form-control">
              <option value="ativo" ${(p.status || "ativo") === "ativo" ? "selected" : ""}>Ativo</option>
              <option value="em_pausa" ${p.status === "em_pausa" ? "selected" : ""}>Em Pausa</option>
              <option value="encerrado" ${p.status === "encerrado" ? "selected" : ""}>Encerrado / Alta</option>
            </select>
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>WhatsApp do Paciente</label>
            <input type="tel" name="telefone" class="form-control" placeholder="(00) 90000-0000" value="${escapeHTML(p.telefone || "")}" />
          </div>
          <div class="form-group">
            <label>Profissão</label>
            <input type="text" name="profissao" class="form-control" value="${escapeHTML(p.profissao || "")}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Familiar / Responsável</label>
            <input type="text" name="nome_responsavel" class="form-control" placeholder="Ex: Maria (Filha)" value="${escapeHTML(p.nome_responsavel || "")}" />
          </div>
          <div class="form-group">
            <label>WhatsApp do Responsável</label>
            <input type="tel" name="telefone_responsavel" class="form-control" value="${escapeHTML(p.telefone_responsavel || "")}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Rua e Número</label>
            <input type="text" name="rua" class="form-control" placeholder="Ex: Rua das Palmeiras, 120" value="${escapeHTML(p.rua || "")}" />
          </div>
          <div class="form-group">
            <label>Bairro *</label>
            <input type="text" name="bairro" class="form-control" value="${escapeHTML(p.bairro || "")}" required />
          </div>
        </div>

        <div class="form-row-3">
          <div class="form-group">
            <label>Cidade</label>
            <input type="text" name="cidade" class="form-control" value="${escapeHTML(p.cidade || "")}" />
          </div>
          <div class="form-group">
            <label>Complemento / Ref.</label>
            <input type="text" name="ponto_referencia" class="form-control" value="${escapeHTML(p.ponto_referencia || "")}" />
          </div>
          <div class="form-group">
            <label>Distância (KM)</label>
            <input type="number" step="0.1" name="distancia_km" class="form-control" value="${escapeHTML(p.distancia_km || "")}" />
          </div>
        </div>

        <div class="form-group">
          <label>Link Google Maps / Coordenadas GPS</label>
          <div style="display:flex;gap:6px">
            <input type="text" id="pac-link-mapa" name="link_mapa" class="form-control" placeholder="https://maps.google.com/..." value="${escapeHTML(p.link_mapa || "")}" />
            <button type="button" id="btn-capturar-gps" class="btn btn-outline btn-sm">📍 GPS Atual</button>
          </div>
        </div>

        <div class="form-group">
          <label>Observações Logísticas (Portaria, estacionamento, animais, etc.)</label>
          <input type="text" name="obs_logistica" class="form-control" placeholder="Ex: Portão azul, estacionar na rampa" value="${escapeHTML(p.obs_logistica || "")}" />
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Diagnóstico / Queixa Principal</label>
            <input type="text" name="diagnostico" class="form-control" value="${escapeHTML(p.diagnostico || "")}" />
          </div>
          <div class="form-group">
            <label>Médico Responsável</label>
            <input type="text" name="medico_responsavel" class="form-control" value="${escapeHTML(p.medico_responsavel || "")}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Comorbidades</label>
            <input type="text" name="comorbidades" class="form-control" placeholder="HAS, DM2..." value="${escapeHTML(p.comorbidades || "")}" />
          </div>
          <div class="form-group">
            <label>Alergias</label>
            <input type="text" name="alergias" class="form-control" value="${escapeHTML(p.alergias || "")}" />
          </div>
        </div>

        <button type="submit" class="btn btn-primary btn-block">Salvar Paciente</button>
      </form>
      `
    );

    document.getElementById("btn-capturar-gps").addEventListener("click", () => {
      if (!navigator.geolocation) {
        showToast("Geolocalização não suportada neste aparelho.", "warning");
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const { latitude, longitude } = pos.coords;
          document.getElementById("pac-link-mapa").value = `https://www.google.com/maps?q=${latitude},${longitude}`;
          showToast("Coordenadas GPS capturadas!", "success");
        },
        () => showToast("Permita o acesso à localização para capturar o GPS.", "warning")
      );
    });

    document.getElementById("form-paciente").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const rua = fd.get("rua") || "";
      const bairro = fd.get("bairro") || "";
      const cidade = fd.get("cidade") || "";
      const enderecoCompleto = [rua, bairro, cidade].filter(Boolean).join(", ");

      const saved = await LocalDB.saveRecord(
        APP_CONFIG.TABLES.PACIENTES,
        {
          ...p,
          nome: fd.get("nome"),
          data_nascimento: fd.get("data_nascimento"),
          cpf: fd.get("cpf"),
          status: fd.get("status"),
          telefone: fd.get("telefone"),
          profissao: fd.get("profissao"),
          nome_responsavel: fd.get("nome_responsavel"),
          telefone_responsavel: fd.get("telefone_responsavel"),
          rua,
          bairro,
          cidade,
          ponto_referencia: fd.get("ponto_referencia"),
          distancia_km: fd.get("distancia_km"),
          endereco_completo: enderecoCompleto,
          link_mapa: fd.get("link_mapa"),
          obs_logistica: fd.get("obs_logistica"),
          diagnostico: fd.get("diagnostico"),
          medico_responsavel: fd.get("medico_responsavel"),
          comorbidades: fd.get("comorbidades"),
          alergias: fd.get("alergias"),
          data_cadastro: p.data_cadastro || todayISO()
        },
        Boolean(existing)
      );

      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Paciente salvo com sucesso!", "success");
      openProntuario(saved.id_registro);
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Alterar Status / Dar Alta ao Paciente.
   */
  function openStatusPacienteModal(pac) {
    openModal(
      `Status do Paciente • ${pac.nome}`,
      `
      <form id="form-status-pac" class="form-grid">
        <div class="form-group">
          <label>Novo Status</label>
          <select name="status" class="form-control">
            <option value="ativo" ${pac.status === "ativo" ? "selected" : ""}>Ativo</option>
            <option value="em_pausa" ${pac.status === "em_pausa" ? "selected" : ""}>Em Pausa</option>
            <option value="encerrado" ${pac.status === "encerrado" ? "selected" : ""}>Encerrado / Alta Fisioterapêutica</option>
          </select>
        </div>
        <div class="form-group">
          <label>Motivo da Alta / Observação</label>
          <textarea name="motivo_alta" class="form-control" placeholder="Ex: Alta por alcance dos objetivos funcionais">${escapeHTML(pac.motivo_alta || "")}</textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Atualizar Status</button>
      </form>
      `
    );

    document.getElementById("form-status-pac").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const st = fd.get("status");
      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.PACIENTES,
        {
          ...pac,
          status: st,
          motivo_alta: fd.get("motivo_alta"),
          data_encerramento: st === "encerrado" ? todayISO() : ""
        },
        true
      );
      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Status atualizado!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Agendar / Editar Atendimento.
   */
  function openAtendimentoModal(existing = null, preselectedPacienteId = "") {
    const a = existing || {};
    const prof = getProfissional();
    const pacId = a.paciente_id || preselectedPacienteId || state.selectedPacienteId || "";
    const defaultDateTime = a.data_hora ? a.data_hora.slice(0, 16) : `${state.agendaDate}T09:00`;

    const pacientesOpts = state.tables.pacientes
      .filter((p) => p.status !== "encerrado" || p.id_registro === pacId)
      .sort((x, y) => (x.nome || "").localeCompare(y.nome || ""))
      .map(
        (p) =>
          `<option value="${escapeHTML(p.id_registro)}" ${p.id_registro === pacId ? "selected" : ""}>${escapeHTML(p.nome)} (${escapeHTML(p.bairro || "s/ bairro")})</option>`
      )
      .join("");

    openModal(
      existing ? "Editar Agendamento" : "Agendar Atendimento Domiciliar",
      `
      <form id="form-atendimento" class="form-grid">
        <div class="form-group">
          <label>Paciente *</label>
          <select id="atend-pac-select" name="paciente_id" class="form-control" required>
            <option value="">Selecione o paciente...</option>
            ${pacientesOpts}
          </select>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Data e Horário *</label>
            <input type="datetime-local" name="data_hora" class="form-control" value="${escapeHTML(defaultDateTime)}" required />
          </div>
          <div class="form-group">
            <label>Duração (min)</label>
            <input type="number" name="duracao_min" class="form-control" value="${escapeHTML(a.duracao_min || prof.duracao_padrao_min || 50)}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Modalidade</label>
            <select id="atend-tipo" name="tipo_atendimento" class="form-control">
              <option value="pacote" ${a.tipo_atendimento === "pacote" ? "selected" : ""}>Sessão de Pacote</option>
              <option value="avulso" ${(!a.tipo_atendimento || a.tipo_atendimento === "avulso") ? "selected" : ""}>Sessão Avulsa</option>
              <option value="avaliacao" ${a.tipo_atendimento === "avaliacao" ? "selected" : ""}>Avaliação</option>
            </select>
          </div>
          <div class="form-group">
            <label>Status na Agenda</label>
            <select name="status_agenda" class="form-control">
              ${APP_CONFIG.DOMAIN_OPTIONS.STATUS_AGENDA.map(
                (st) => `<option value="${st}" ${(a.status_agenda || "agendado") === st ? "selected" : ""}>${formatStatusAgenda(st)}</option>`
              ).join("")}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label>Vincular ao Pacote / Plano Vigente</label>
          <select id="atend-plano-select" name="plano_id" class="form-control">
            <option value="">Sem pacote vinculado (Avulso)</option>
          </select>
        </div>

        <div class="form-group">
          <label>Observações Internas</label>
          <input type="text" name="obs_internas" class="form-control" placeholder="Ex: Levar TENS e faixa elástica média" value="${escapeHTML(a.obs_internas || "")}" />
        </div>

        <div style="display:flex;gap:8px">
          <button type="submit" class="btn btn-primary" style="flex:1">Salvar Agendamento</button>
          ${
            existing
              ? `<button type="button" id="btn-del-atend" class="btn btn-danger">Excluir</button>`
              : ""
          }
        </div>
      </form>
      `
    );

    const pacSel = document.getElementById("atend-pac-select");
    const planoSel = document.getElementById("atend-plano-select");
    const tipoSel = document.getElementById("atend-tipo");

    const populatePlanosForPac = (pid) => {
      const planos = state.tables.planos_pacotes.filter(
        (pl) => pl.paciente_id === pid && (pl.status !== "finalizado" || pl.id_registro === a.plano_id)
      );
      planoSel.innerHTML =
        `<option value="">Sem pacote vinculado (Avulso)</option>` +
        planos
          .map(
            (pl) =>
              `<option value="${escapeHTML(pl.id_registro)}" ${pl.id_registro === a.plano_id || (!existing && planos.length === 1) ? "selected" : ""}>${escapeHTML(pl.nome_plano)}</option>`
          )
          .join("");
      if (planoSel.value && !existing) tipoSel.value = "pacote";
    };

    if (pacSel.value) populatePlanosForPac(pacSel.value);
    pacSel.addEventListener("change", () => populatePlanosForPac(pacSel.value));

    const btnDel = document.getElementById("btn-del-atend");
    if (btnDel && existing) {
      btnDel.addEventListener("click", async () => {
        await LocalDB.deleteRecord(APP_CONFIG.TABLES.ATENDIMENTOS, existing.id_registro);
        if (existing.plano_id) await refreshPlanoCounters(existing.plano_id);
        await reloadStateFromLocalDB();
        renderAll();
        updateSyncIndicator();
        closeModal();
        showToast("Atendimento excluído.", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      });
    }

    document.getElementById("form-atendimento").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const planoId = fd.get("plano_id") || "";

      const saved = await LocalDB.saveRecord(
        APP_CONFIG.TABLES.ATENDIMENTOS,
        {
          ...a,
          paciente_id: fd.get("paciente_id"),
          data_hora: fd.get("data_hora"),
          duracao_min: parseNum(fd.get("duracao_min")) || 50,
          tipo_atendimento: fd.get("tipo_atendimento"),
          status_agenda: fd.get("status_agenda"),
          plano_id: planoId,
          status_evolucao: a.status_evolucao || "pendente",
          obs_internas: fd.get("obs_internas")
        },
        Boolean(existing)
      );

      if (saved.plano_id) await refreshPlanoCounters(saved.plano_id);
      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Agendamento salvo!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Formulário de Evolução Clínica:
   * Inclui Sinais Vitais (PA, FC, SpO2), EVA Pré/Pós, Atalhos de Conduta,
   * Ditado por Voz + IA Groq (`ia_extrair`), Assinatura Digital na Tela (`<canvas>`)
   * e botão "Salvar e Gerar Texto pro WhatsApp".
   */
  function openEvolucaoModal(atend) {
    const pac = findPaciente(atend.paciente_id);
    const condutaTemplates = state.tables.templates_config.filter(
      (t) => t.tipo_template === "conduta_evolucao"
    );

    openModal(
      `Evolução Clínica • ${pac ? pac.nome : ""}`,
      `
      <form id="form-evolucao" class="form-grid">
        <!-- Painel de Ditado Rápido + Estruturação por IA Groq -->
        <div class="ai-box">
          <div class="ai-box-header">
            <span>✨ Ditado Rápido / IA Clínica</span>
            <div class="btn-group-inline">
              <button type="button" id="btn-voz-ia" class="btn btn-outline btn-sm">🎙️ Ditar</button>
              <button type="button" id="btn-estruturar-ia" class="btn btn-primary btn-sm">Preencher com IA</button>
            </div>
          </div>
          <textarea id="ia-relato-livre" class="form-control" style="min-height:60px" placeholder="Ex: PA 120 por 80, saturação 97, FC 76, dor inicial 6 caiu para 2 após liberação miofascial e treino de marcha..."></textarea>
        </div>

        <div class="form-row-3">
          <div class="form-group">
            <label>PA (mmHg)</label>
            <input type="text" id="ev-pa" name="pa" class="form-control" placeholder="120/80" value="${escapeHTML(atend.pa || "")}" />
          </div>
          <div class="form-group">
            <label>FC (bpm)</label>
            <input type="text" id="ev-fc" name="fc" class="form-control" placeholder="74" value="${escapeHTML(atend.fc || "")}" />
          </div>
          <div class="form-group">
            <label>SpO2 (%)</label>
            <input type="text" id="ev-spo2" name="spo2" class="form-control" placeholder="98" value="${escapeHTML(atend.spo2 || "")}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Dor Pré-Sessão (EVA 0-10)</label>
            <input type="number" min="0" max="10" id="ev-eva-pre" name="eva_pre" class="form-control" value="${escapeHTML(atend.eva_pre ?? "")}" />
          </div>
          <div class="form-group">
            <label>Dor Pós-Sessão (EVA 0-10)</label>
            <input type="number" min="0" max="10" id="ev-eva-pos" name="eva_pos" class="form-control" value="${escapeHTML(atend.eva_pos ?? "")}" />
          </div>
        </div>

        ${
          condutaTemplates.length > 0
            ? `<div class="form-group">
                <label>Atalhos de Conduta (1 toque para inserir)</label>
                <div class="chips-row" style="margin-bottom:0">
                  ${condutaTemplates
                    .map(
                      (t) =>
                        `<button type="button" class="chip" data-insert-conduta="${escapeHTML(t.conteudo)}">+ ${escapeHTML(t.titulo)}</button>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        <div class="form-group">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <label>Conduta Realizada *</label>
            <button type="button" id="btn-voz-conduta" class="btn-icon-only" title="Ditar conduta">🎙️</button>
          </div>
          <textarea id="ev-conduta" name="conduta_evolucao" class="form-control" required placeholder="Descreva os procedimentos fisioterapêuticos realizados...">${escapeHTML(atend.conduta_evolucao || "")}</textarea>
        </div>

        <div class="form-group">
          <label>Resposta do Paciente / Intercorrências</label>
          <input type="text" id="ev-resposta" name="resposta_paciente" class="form-control" placeholder="Boa tolerância, sem intercorrências" value="${escapeHTML(atend.resposta_paciente || "")}" />
        </div>

        <div class="form-group">
          <label>Resumo para WhatsApp da Família (Opcional)</label>
          <textarea id="ev-resumo-wa" name="resumo_whatsapp" class="form-control" style="min-height:58px" placeholder="Mensagem amigável para enviar ao familiar responsável...">${escapeHTML(atend.resumo_whatsapp || "")}</textarea>
        </div>

        <!-- Assinatura Digital do Paciente / Responsável na Tela -->
        <div class="form-group">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <label>Assinatura do Paciente / Responsável (Opcional)</label>
            <button type="button" id="btn-clear-sig" class="btn btn-outline btn-sm">Limpar</button>
          </div>
          <div class="signature-pad-wrap">
            <canvas id="sig-canvas" class="signature-canvas" width="560" height="130"></canvas>
          </div>
        </div>

        <div class="form-grid">
          <button type="submit" data-send-wa="0" class="btn btn-primary btn-block">
            💾 Salvar Evolução
          </button>
          <button type="submit" data-send-wa="1" class="btn btn-whatsapp btn-block">
            💬 Salvar e Enviar Resumo no WhatsApp
          </button>
        </div>
      </form>
      `
    );

    // Atalhos de conduta
    document.querySelectorAll("[data-insert-conduta]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const area = document.getElementById("ev-conduta");
        const txt = chip.dataset.insertConduta;
        area.value = area.value ? `${area.value.trim()}\n${txt}` : txt;
      });
    });

    // Ditado por voz
    document.getElementById("btn-voz-ia").addEventListener("click", (e) =>
      startVoiceDictation("ia-relato-livre", e.currentTarget)
    );
    document.getElementById("btn-voz-conduta").addEventListener("click", (e) =>
      startVoiceDictation("ev-conduta", e.currentTarget)
    );

    // Extração com IA Groq
    document.getElementById("btn-estruturar-ia").addEventListener("click", async (e) => {
      const relato = document.getElementById("ia-relato-livre").value.trim();
      if (!relato) {
        showToast("Digite ou dite um relato rápido antes de acionar a IA.", "warning");
        return;
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Estruturando...";
      try {
        const s = await callGroqExtract("evolucao", relato);
        if (s.pa) document.getElementById("ev-pa").value = s.pa;
        if (s.fc) document.getElementById("ev-fc").value = s.fc;
        if (s.spo2) document.getElementById("ev-spo2").value = s.spo2;
        if (s.eva_pre !== undefined && s.eva_pre !== "") document.getElementById("ev-eva-pre").value = s.eva_pre;
        if (s.eva_pos !== undefined && s.eva_pos !== "") document.getElementById("ev-eva-pos").value = s.eva_pos;
        if (s.conduta_evolucao) document.getElementById("ev-conduta").value = s.conduta_evolucao;
        if (s.resposta_paciente) document.getElementById("ev-resposta").value = s.resposta_paciente;
        if (s.resumo_whatsapp) document.getElementById("ev-resumo-wa").value = s.resumo_whatsapp;
        showToast("Campos preenchidos pela IA! Revise antes de salvar.", "success");
      } catch (err) {
        showToast(err.message, "warning");
      } finally {
        btn.disabled = false;
        btn.textContent = "Preencher com IA";
      }
    });

    // Inicializa Canvas de Assinatura Touch/Mouse
    const sigPad = setupSignatureCanvas("sig-canvas");
    document.getElementById("btn-clear-sig").addEventListener("click", () => sigPad.clear());

    let sendWaOnSubmit = false;
    document.querySelectorAll("#form-evolucao button[type='submit']").forEach((b) => {
      b.addEventListener("click", () => {
        sendWaOnSubmit = b.dataset.sendWa === "1";
      });
    });

    document.getElementById("form-evolucao").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);

      let pendingSigFile = null;
      let sigUrl = atend.assinatura_paciente_url || "";
      if (sigPad.hasDrawing()) {
        const dataUrl = sigPad.toDataURL();
        sigUrl = dataUrl;
        pendingSigFile = {
          fileName: `assinatura_${atend.id_registro}.png`,
          mimeType: "image/png",
          base64: dataUrl,
          sizeBytes: Math.round(dataUrl.length * 0.75),
          urlField: "assinatura_paciente_url",
          idField: "anexo_drive_id"
        };
      }

      const conduta = fd.get("conduta_evolucao");
      const dtParts = formatDateTimeParts(atend.data_hora);
      const resumoWa =
        fd.get("resumo_whatsapp") ||
        `Olá! Atendimento de fisioterapia de ${pac ? pac.nome : ""} concluído hoje (${dtParts.date}). PA: ${fd.get("pa") || "-"}, SpO2: ${fd.get("spo2") || "-"}%. Conduta: ${conduta}`;

      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.ATENDIMENTOS,
        {
          ...atend,
          status_agenda: "realizado",
          status_evolucao: "concluida",
          pa: fd.get("pa"),
          fc: fd.get("fc"),
          spo2: fd.get("spo2"),
          eva_pre: fd.get("eva_pre"),
          eva_pos: fd.get("eva_pos"),
          conduta_evolucao: conduta,
          resposta_paciente: fd.get("resposta_paciente"),
          resumo_whatsapp: resumoWa,
          assinatura_paciente_url: sigUrl
        },
        true,
        pendingSigFile
      );

      if (atend.plano_id) await refreshPlanoCounters(atend.plano_id);
      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Evolução clínica salva!", "success");

      if (sendWaOnSubmit && pac) {
        openWhatsAppDirect(pac.telefone_responsavel || pac.telefone, resumoWa);
      }
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Anamnese & Reavaliação.
   */
  function openAnamneseModal(pacienteId, existing = null) {
    const an = existing || {};
    openModal(
      existing ? "Editar Avaliação" : "Nova Anamnese / Avaliação",
      `
      <form id="form-anamnese" class="form-grid">
        <div class="form-row-2">
          <div class="form-group">
            <label>Tipo de Avaliação</label>
            <select name="tipo_avaliacao" class="form-control">
              <option value="Avaliação Inicial" ${an.tipo_avaliacao === "Avaliação Inicial" ? "selected" : ""}>Avaliação Inicial</option>
              <option value="Reavaliação" ${an.tipo_avaliacao === "Reavaliação" ? "selected" : ""}>Reavaliação Comparativa</option>
            </select>
          </div>
          <div class="form-group">
            <label>Data</label>
            <input type="date" name="data" class="form-control" value="${escapeHTML((an.data || todayISO()).slice(0, 10))}" required />
          </div>
        </div>
        <div class="form-group">
          <label>Queixa Principal *</label>
          <input type="text" name="queixa_principal" class="form-control" value="${escapeHTML(an.queixa_principal || "")}" required />
        </div>
        <div class="form-group">
          <label>História da Moléstia Atual (HMA) e Pregressa (HMP)</label>
          <textarea name="hma" class="form-control">${escapeHTML(an.hma || "")}</textarea>
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label>EVA Dor (0-10)</label>
            <input type="number" min="0" max="10" name="eva_inicial" class="form-control" value="${escapeHTML(an.eva_inicial ?? "")}" />
          </div>
          <div class="form-group">
            <label>PA Basal</label>
            <input type="text" name="pa_basal" class="form-control" placeholder="120/80" value="${escapeHTML(an.pa_basal || "")}" />
          </div>
          <div class="form-group">
            <label>SpO2 Basal (%)</label>
            <input type="text" name="spo2_basal" class="form-control" placeholder="98" value="${escapeHTML(an.spo2_basal || "")}" />
          </div>
        </div>
        <div class="form-group">
          <label>Medicações em Uso</label>
          <input type="text" name="medicacoes" class="form-control" value="${escapeHTML(an.medicacoes || "")}" />
        </div>
        <div class="form-group">
          <label>Objetivos Terapêuticos</label>
          <textarea name="objetivos" class="form-control">${escapeHTML(an.objetivos || "")}</textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Salvar Avaliação</button>
      </form>
      `
    );

    document.getElementById("form-anamnese").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.ANAMNESES,
        {
          ...an,
          paciente_id: pacienteId,
          tipo_avaliacao: fd.get("tipo_avaliacao"),
          data: fd.get("data"),
          queixa_principal: fd.get("queixa_principal"),
          hma: fd.get("hma"),
          eva_inicial: fd.get("eva_inicial"),
          pa_basal: fd.get("pa_basal"),
          spo2_basal: fd.get("spo2_basal"),
          medicacoes: fd.get("medicacoes"),
          objetivos: fd.get("objetivos")
        },
        Boolean(existing)
      );
      await reloadStateFromLocalDB();
      renderProntuarioTabContent();
      updateSyncIndicator();
      closeModal();
      showToast("Avaliação registrada!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Upload Offline-First de Anexos do Paciente (Exames, Laudos, Termos via Câmera ou PDF).
   */
  function openAnexoModal(pacienteId) {
    openModal(
      "Anexar Exame, Laudo ou Termo",
      `
      <form id="form-anexo-pac" class="form-grid">
        <div class="form-row-2">
          <div class="form-group">
            <label>Tipo de Documento</label>
            <select name="tipo" class="form-control">
              <option value="exame">Exame de Imagem / Lab</option>
              <option value="laudo">Laudo Médico</option>
              <option value="pedido_medico">Pedido de Fisioterapia</option>
              <option value="termo_consentimento">Termo de Consentimento</option>
            </select>
          </div>
          <div class="form-group">
            <label>Título *</label>
            <input type="text" name="titulo" class="form-control" placeholder="Ex: Raio-X Quadril Direito" required />
          </div>
        </div>
        <div class="form-group">
          <label>Foto da Câmera ou Arquivo PDF (máx ${APP_CONFIG.MAX_UPLOAD_MB} MB) *</label>
          <input type="file" id="input-anexo-file" accept="image/*,application/pdf" capture="environment" class="form-control" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Salvar Anexo</button>
      </form>
      `
    );

    document.getElementById("form-anexo-pac").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const fileEl = document.getElementById("input-anexo-file");
      if (!fileEl.files || !fileEl.files[0]) return;

      try {
        const comp = await compressOrReadAttachment(fileEl.files[0]);
        await LocalDB.saveRecord(
          APP_CONFIG.TABLES.ANEXOS,
          {
            paciente_id: pacienteId,
            tipo: fd.get("tipo"),
            titulo: fd.get("titulo"),
            mime_type: comp.mimeType,
            tamanho_bytes: comp.sizeBytes,
            arquivo_url: comp.mimeType.startsWith("image/") ? comp.base64 : "",
            data_upload: todayISO()
          },
          false,
          {
            ...comp,
            urlField: "anexo_url",
            idField: "anexo_drive_id",
            extraUrlField: "arquivo_url"
          }
        );

        await reloadStateFromLocalDB();
        renderProntuarioTabContent();
        updateSyncIndicator();
        closeModal();
        showToast("Anexo salvo! Upload ao Google Drive ocorrerá automaticamente.", "success");
        if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  /**
   * Modal Novo Plano / Pacote (com cálculo automático de valor unitário e geração opcional de recebimento).
   */
  function openPlanoModal(preselectedPacienteId = "", existing = null) {
    const pl = existing || {};
    const prof = getProfissional();
    const pacId = pl.paciente_id || preselectedPacienteId || "";

    openModal(
      existing ? "Editar Plano / Pacote" : "Lançar Pacote ou Atendimento Único",
      `
      <form id="form-plano" class="form-grid">
        <div class="form-group">
          <label>Paciente *</label>
          <select name="paciente_id" class="form-control" required>
            <option value="">Selecione...</option>
            ${state.tables.pacientes
              .map(
                (p) =>
                  `<option value="${escapeHTML(p.id_registro)}" ${p.id_registro === pacId ? "selected" : ""}>${escapeHTML(p.nome)}</option>`
              )
              .join("")}
          </select>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Modalidade</label>
            <select id="pl-tipo" name="tipo" class="form-control">
              <option value="pacote" ${(pl.tipo || "pacote") === "pacote" ? "selected" : ""}>Pacote de Sessões</option>
              <option value="unico" ${pl.tipo === "unico" ? "selected" : ""}>Atendimento Único (Avulso)</option>
            </select>
          </div>
          <div class="form-group">
            <label>Nome do Plano *</label>
            <input type="text" id="pl-nome" name="nome_plano" class="form-control" value="${escapeHTML(pl.nome_plano || "Pacote 10 Sessões")}" required />
          </div>
        </div>

        <div class="form-row-3">
          <div class="form-group">
            <label>Total de Sessões</label>
            <input type="number" min="1" id="pl-qtd" name="qtd_sessoes_total" class="form-control" value="${escapeHTML(pl.qtd_sessoes_total || 10)}" required />
          </div>
          <div class="form-group">
            <label>Valor Total (R$)</label>
            <input type="number" step="0.01" id="pl-total" name="valor_total" class="form-control" value="${escapeHTML(pl.valor_total || (parseNum(prof.valor_sessao_avulsa) || 150) * 10)}" required />
          </div>
          <div class="form-group">
            <label>Unitário (R$)</label>
            <input type="number" step="0.01" id="pl-unit" name="valor_unitario" class="form-control" value="${escapeHTML(pl.valor_unitario || (parseNum(prof.valor_sessao_avulsa) || 150))}" readonly />
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Data de Início</label>
            <input type="date" name="data_inicio" class="form-control" value="${escapeHTML((pl.data_inicio || todayISO()).slice(0, 10))}" />
          </div>
          <div class="form-group">
            <label>Status do Plano</label>
            <select name="status" class="form-control">
              <option value="em_andamento" ${(pl.status || "em_andamento") === "em_andamento" ? "selected" : ""}>Em Andamento</option>
              <option value="finalizado" ${pl.status === "finalizado" ? "selected" : ""}>Finalizado</option>
            </select>
          </div>
        </div>

        ${
          !existing
            ? `<label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600">
                <input type="checkbox" id="pl-gerar-cobranca" checked />
                Gerar lançamento correspondente em Recebimentos (Financeiro)
              </label>`
            : ""
        }

        <button type="submit" class="btn btn-primary btn-block">Salvar Plano</button>
      </form>
      `
    );

    const elQtd = document.getElementById("pl-qtd");
    const elTotal = document.getElementById("pl-total");
    const elUnit = document.getElementById("pl-unit");
    const recalcUnit = () => {
      const q = Math.max(1, parseNum(elQtd.value));
      const t = parseNum(elTotal.value);
      elUnit.value = (t / q).toFixed(2);
    };
    elQtd.addEventListener("input", recalcUnit);
    elTotal.addEventListener("input", recalcUnit);

    document.getElementById("form-plano").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const savedPlano = await LocalDB.saveRecord(
        APP_CONFIG.TABLES.PLANOS,
        {
          ...pl,
          paciente_id: fd.get("paciente_id"),
          tipo: fd.get("tipo"),
          nome_plano: fd.get("nome_plano"),
          qtd_sessoes_total: parseNum(fd.get("qtd_sessoes_total")),
          qtd_sessoes_realizadas: pl.qtd_sessoes_realizadas || 0,
          valor_total: parseNum(fd.get("valor_total")),
          valor_unitario: parseNum(fd.get("valor_unitario")),
          data_inicio: fd.get("data_inicio"),
          status: fd.get("status")
        },
        Boolean(existing)
      );

      const chkCobranca = document.getElementById("pl-gerar-cobranca");
      if (!existing && chkCobranca && chkCobranca.checked) {
        await LocalDB.saveRecord(
          APP_CONFIG.TABLES.RECEBIMENTOS,
          {
            paciente_id: savedPlano.paciente_id,
            plano_id: savedPlano.id_registro,
            descricao: savedPlano.nome_plano,
            valor: savedPlano.valor_total,
            valor_pago: 0,
            data_vencimento: savedPlano.data_inicio || todayISO(),
            forma_pagamento: "Pix",
            status: "pendente"
          },
          false
        );
      }

      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Plano salvo!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Recebimento (Entrada Financeira).
   */
  function openRecebimentoModal(preselectedPacienteId = "", existing = null) {
    const r = existing || {};
    const pacId = r.paciente_id || preselectedPacienteId || "";
    const prof = getProfissional();

    openModal(
      existing ? "Editar Recebimento" : "Novo Recebimento (Entrada)",
      `
      <form id="form-recebimento" class="form-grid">
        <div class="form-group">
          <label>Paciente *</label>
          <select name="paciente_id" class="form-control" required>
            <option value="">Selecione...</option>
            ${state.tables.pacientes
              .map(
                (p) =>
                  `<option value="${escapeHTML(p.id_registro)}" ${p.id_registro === pacId ? "selected" : ""}>${escapeHTML(p.nome)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="form-group">
          <label>Descrição *</label>
          <input type="text" name="descricao" class="form-control" placeholder="Ex: Pacote 10 sessões / Sessão avulsa" value="${escapeHTML(r.descricao || "Atendimento Fisioterapia")}" required />
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Valor Total (R$) *</label>
            <input type="number" step="0.01" name="valor" class="form-control" value="${escapeHTML(r.valor ?? (prof.valor_sessao_avulsa || 150))}" required />
          </div>
          <div class="form-group">
            <label>Status</label>
            <select name="status" class="form-control">
              <option value="pago" ${r.status === "pago" ? "selected" : ""}>Pago</option>
              <option value="pendente" ${(!r.status || r.status === "pendente") ? "selected" : ""}>A Receber (Pendente)</option>
              <option value="parcial" ${r.status === "parcial" ? "selected" : ""}>Pago Parcial</option>
            </select>
          </div>
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label>Vencimento</label>
            <input type="date" name="data_vencimento" class="form-control" value="${escapeHTML((r.data_vencimento || todayISO()).slice(0, 10))}" />
          </div>
          <div class="form-group">
            <label>Data Pagamento</label>
            <input type="date" name="data_pagamento" class="form-control" value="${escapeHTML((r.data_pagamento || todayISO()).slice(0, 10))}" />
          </div>
          <div class="form-group">
            <label>Forma</label>
            <select name="forma_pagamento" class="form-control">
              ${APP_CONFIG.DOMAIN_OPTIONS.FORMAS_PAGAMENTO.map(
                (f) => `<option value="${f}" ${r.forma_pagamento === f ? "selected" : ""}>${f}</option>`
              ).join("")}
            </select>
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Salvar Recebimento</button>
      </form>
      `
    );

    document.getElementById("form-recebimento").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const st = fd.get("status");
      const val = parseNum(fd.get("valor"));
      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.RECEBIMENTOS,
        {
          ...r,
          paciente_id: fd.get("paciente_id"),
          descricao: fd.get("descricao"),
          valor: val,
          valor_pago: st === "pago" ? val : parseNum(r.valor_pago || 0),
          status: st,
          data_vencimento: fd.get("data_vencimento"),
          data_pagamento: st === "pago" ? fd.get("data_pagamento") || todayISO() : "",
          forma_pagamento: fd.get("forma_pagamento")
        },
        Boolean(existing)
      );
      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Recebimento salvo!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Nova Despesa Domiciliar (Deslocamento/KM, Materiais, Fixas + Comprovante).
   */
  function openDespesaModal(existing = null) {
    const d = existing || {};
    openModal(
      existing ? "Editar Despesa" : "Nova Despesa (Saída)",
      `
      <form id="form-despesa" class="form-grid">
        <div class="form-group">
          <label>Categoria Domiciliar *</label>
          <select name="categoria" class="form-control" required>
            ${APP_CONFIG.DOMAIN_OPTIONS.CATEGORIAS_DESPESA.map(
              (c) => `<option value="${c.id}" ${d.categoria === c.id ? "selected" : ""}>${escapeHTML(c.label)}</option>`
            ).join("")}
          </select>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Descrição *</label>
            <input type="text" name="descricao" class="form-control" placeholder="Ex: Abastecimento gasolina / Luvas e álcool" value="${escapeHTML(d.descricao || "")}" required />
          </div>
          <div class="form-group">
            <label>Valor (R$) *</label>
            <input type="number" step="0.01" name="valor" class="form-control" value="${escapeHTML(d.valor || "")}" required />
          </div>
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label>Data</label>
            <input type="date" name="data" class="form-control" value="${escapeHTML((d.data || todayISO()).slice(0, 10))}" required />
          </div>
          <div class="form-group">
            <label>Forma Pag.</label>
            <select name="forma_pagamento" class="form-control">
              ${APP_CONFIG.DOMAIN_OPTIONS.FORMAS_PAGAMENTO.map(
                (f) => `<option value="${f}" ${d.forma_pagamento === f ? "selected" : ""}>${f}</option>`
              ).join("")}
            </select>
          </div>
          <div class="form-group">
            <label>KM Rodados (Opc.)</label>
            <input type="number" step="0.1" name="km_rodados" class="form-control" value="${escapeHTML(d.km_rodados || "")}" />
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600">
          <input type="checkbox" name="recorrente" ${String(d.recorrente) === "true" ? "checked" : ""} />
          Despesa mensal recorrente
        </label>
        <div class="form-group">
          <label>Foto do Comprovante / Nota Fiscal (Opcional)</label>
          <input type="file" id="desp-anexo-file" accept="image/*,application/pdf" capture="environment" class="form-control" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Salvar Despesa</button>
      </form>
      `
    );

    document.getElementById("form-despesa").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const fileEl = document.getElementById("desp-anexo-file");
      let pendingFile = null;
      let previewUrl = d.anexo_url || "";

      if (fileEl.files && fileEl.files[0]) {
        const comp = await compressOrReadAttachment(fileEl.files[0]);
        if (comp.mimeType.startsWith("image/")) previewUrl = comp.base64;
        pendingFile = {
          ...comp,
          urlField: "anexo_url",
          idField: "anexo_drive_id"
        };
      }

      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.DESPESAS,
        {
          ...d,
          categoria: fd.get("categoria"),
          descricao: fd.get("descricao"),
          valor: parseNum(fd.get("valor")),
          data: fd.get("data"),
          forma_pagamento: fd.get("forma_pagamento"),
          km_rodados: fd.get("km_rodados"),
          recorrente: fd.get("recorrente") === "on",
          status: "pago",
          anexo_url: previewUrl
        },
        Boolean(existing),
        pendingFile
      );

      await reloadStateFromLocalDB();
      renderAll();
      updateSyncIndicator();
      closeModal();
      showToast("Despesa registrada!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * Modal Editar / Criar Template de WhatsApp ou Conduta Clínica.
   */
  function openTemplateModal(tipoTemplate, existing = null) {
    const t = existing || {};
    openModal(
      existing ? "Editar Modelo" : "Novo Modelo Rápido",
      `
      <form id="form-template" class="form-grid">
        <div class="form-group">
          <label>Título do Atalho *</label>
          <input type="text" name="titulo" class="form-control" value="${escapeHTML(t.titulo || "")}" required />
        </div>
        <div class="form-group">
          <label>Conteúdo *</label>
          <textarea name="conteudo" class="form-control" required>${escapeHTML(t.conteudo || "")}</textarea>
          ${
            tipoTemplate === "whatsapp"
              ? `<span class="muted-label">Variáveis aceitas: {{nome}}, {{data}}, {{hora}}, {{minutos}}, {{valor}}, {{chave_pix}}</span>`
              : ""
          }
        </div>
        <button type="submit" class="btn btn-primary btn-block">Salvar Modelo</button>
      </form>
      `
    );

    document.getElementById("form-template").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await LocalDB.saveRecord(
        APP_CONFIG.TABLES.TEMPLATES,
        {
          ...t,
          tipo_template: tipoTemplate,
          chave_atalho: t.chave_atalho || slugify(fd.get("titulo")),
          titulo: fd.get("titulo"),
          conteudo: fd.get("conteudo"),
          ativo: true
        },
        Boolean(existing)
      );
      await reloadStateFromLocalDB();
      renderConfig();
      updateSyncIndicator();
      closeModal();
      showToast("Modelo salvo!", "success");
      if (navigator.onLine && isBackendConfigured()) syncWithServer(true);
    });
  }

  /**
   * ==========================================================================
   * 10. EXPORTAÇÃO DE DOCUMENTOS EM PDF (RECIBO CREFITO E RELATÓRIO DE ALTA)
   * ==========================================================================
   */

  function openReciboPDFModal(rec) {
    const pac = findPaciente(rec.paciente_id) || {};
    const prof = getProfissional();
    const logoUrl = APP_UTILS.getDriveRenderUrl(APP_CONFIG.LOGO_DRIVE_URL);

    const htmlDoc = `
      <div class="print-doc-header">
        <div style="display:flex;align-items:center;gap:12px">
          <img src="${escapeHTML(logoUrl)}" alt="Logo" style="width:52px;height:52px;object-fit:contain" />
          <div>
            <strong style="font-size:16px">${escapeHTML(prof.nome)}</strong><br/>
            <span>${escapeHTML(prof.especialidade || "Fisioterapia Domiciliar")} • ${escapeHTML(prof.crefito || "CREFITO não informado")}</span><br/>
            <span>Tel: ${escapeHTML(prof.telefone || "-")}</span>
          </div>
        </div>
        <div style="text-align:right">
          <strong style="font-size:16px;color:#002146">RECIBO DE HONORÁRIOS</strong><br/><span style="font-size:10.5px;color:#09857D;font-weight:700">CUIDADO • MOVIMENTO • QUALIDADE DE VIDA</span><br/>
          <span>Data: ${formatDateBR(rec.data_pagamento || todayISO())}</span>
        </div>
      </div>

      <div class="print-section" style="padding:14px;border:1px solid #CBD5E1;border-radius:8px">
        <p style="margin-bottom:10px">
          Recebi de <strong>${escapeHTML(pac.nome || "Paciente")}</strong>
          ${pac.cpf ? `(CPF: ${escapeHTML(pac.cpf)})` : ""} a importância de
          <strong>${formatBRL(rec.valor_pago || rec.valor)}</strong>,
          referente a serviços prestados de Fisioterapia Domiciliar:
          <strong>${escapeHTML(rec.descricao || "Atendimento Fisioterapêutico")}</strong>.
        </p>
        <p><strong>Forma de Pagamento:</strong> ${escapeHTML(rec.forma_pagamento || "Pix")}</p>
      </div>

      <div class="print-signature-line">
        ${prof.assinatura_url ? `<img src="${escapeHTML(prof.assinatura_url)}" alt="Assinatura" style="max-height:58px;display:block;margin:0 auto 4px" />` : `<div style="height:40px"></div>`}
        <div style="border-top:1px solid #334155;width:260px;margin:0 auto;padding-top:4px">
          <strong>${escapeHTML(prof.nome)}</strong><br/>
          <span>${escapeHTML(prof.crefito || "")}</span>
        </div>
      </div>
    `;

    openModal(
      "Recibo para Reembolso / IR",
      `
      <div class="card" style="margin-bottom:14px">${htmlDoc}</div>
      <button type="button" id="btn-trigger-print-recibo" class="btn btn-primary btn-block">
        🖨️ Imprimir / Salvar Recibo em PDF
      </button>
      `
    );

    document.getElementById("btn-trigger-print-recibo").addEventListener("click", () => {
      const printArea = document.getElementById("print-area");
      printArea.innerHTML = htmlDoc;
      window.print();
    });
  }

  function openRelatorioAltaModal(pac) {
    const prof = getProfissional();
    const logoUrl = APP_UTILS.getDriveRenderUrl(APP_CONFIG.LOGO_DRIVE_URL);
    const anamneses = state.tables.anamneses.filter((a) => a.paciente_id === pac.id_registro);
    const sessoes = state.tables.atendimentos
      .filter((a) => a.paciente_id === pac.id_registro && a.status_agenda === "realizado")
      .sort((a, b) => (a.data_hora || "").localeCompare(b.data_hora || ""));

    const buildReportHTML = (sinteseIA = "") => `
      <div class="print-doc-header">
        <div style="display:flex;align-items:center;gap:12px">
          <img src="${escapeHTML(logoUrl)}" alt="Logo" style="width:52px;height:52px;object-fit:contain" />
          <div>
            <strong style="font-size:16px">${escapeHTML(prof.nome)}</strong><br/>
            <span>${escapeHTML(prof.especialidade || "Fisioterapia")} • ${escapeHTML(prof.crefito || "")}</span>
          </div>
        </div>
        <div style="text-align:right">
          <strong style="color:#002146">PRONTUÁRIO / RELATÓRIO FISIOTERAPÊUTICO</strong><br/><span style="font-size:10.5px;color:#09857D;font-weight:700">CUIDADO • MOVIMENTO • QUALIDADE DE VIDA</span><br/>
          <span>Emissão: ${formatDateBR(todayISO())}</span>
        </div>
      </div>

      <div class="print-section">
        <strong>1. Identificação do Paciente</strong>
        <p>Nome: ${escapeHTML(pac.nome)} • Nascimento: ${formatDateBR(pac.data_nascimento)} • CPF: ${escapeHTML(pac.cpf || "-")}</p>
        <p>Diagnóstico Clínico: ${escapeHTML(pac.diagnostico || "-")} • Médico: ${escapeHTML(pac.medico_responsavel || "-")}</p>
        <p>Comorbidades: ${escapeHTML(pac.comorbidades || "-")} • Status: ${formatStatusPaciente(pac.status)}</p>
      </div>

      ${
        sinteseIA
          ? `<div class="print-section">
              <strong>2. Síntese Clínica de Evolução / Alta</strong>
              <p>${escapeHTML(sinteseIA)}</p>
            </div>`
          : ""
      }

      <div class="print-section">
        <strong>Avaliações / Anamnese (${anamneses.length})</strong>
        ${
          anamneses.length === 0
            ? "<p>Sem avaliações registradas.</p>"
            : anamneses
                .map(
                  (an) =>
                    `<p>• <strong>${formatDateBR(an.data)} (${escapeHTML(an.tipo_avaliacao)}):</strong> Queixa: ${escapeHTML(an.queixa_principal || "-")}. EVA: ${escapeHTML(an.eva_inicial ?? "-")}/10. Objetivos: ${escapeHTML(an.objetivos || "-")}</p>`
                )
                .join("")
        }
      </div>

      <div class="print-section">
        <strong>Histórico de Evoluções Realizadas (${sessoes.length} sessões)</strong>
        ${
          sessoes.length === 0
            ? "<p>Sem sessões concluídas.</p>"
            : sessoes
                .map((s) => {
                  const dt = formatDateTimeParts(s.data_hora);
                  return `<p style="margin-top:4px">• <strong>${dt.date}</strong> [PA: ${escapeHTML(s.pa || "-")}, SpO2: ${escapeHTML(s.spo2 || "-")}%, EVA Pós: ${escapeHTML(s.eva_pos ?? "-")}]: ${escapeHTML(s.conduta_evolucao || "Sem texto.")}</p>`;
                })
                .join("")
        }
      </div>

      <div class="print-signature-line">
        ${prof.assinatura_url ? `<img src="${escapeHTML(prof.assinatura_url)}" alt="Assinatura" style="max-height:58px;display:block;margin:0 auto 4px" />` : `<div style="height:40px"></div>`}
        <div style="border-top:1px solid #334155;width:260px;margin:0 auto;padding-top:4px">
          <strong>${escapeHTML(prof.nome)}</strong><br/>
          <span>${escapeHTML(prof.crefito || "")}</span>
        </div>
      </div>
    `;

    openModal(
      `Exportar Prontuário / Relatório • ${pac.nome}`,
      `
      <div class="btn-group-inline" style="margin-bottom:10px">
        <button type="button" id="btn-gerar-sintese-ia" class="btn btn-outline btn-sm">✨ Redigir Síntese de Alta com IA</button>
        <button type="button" id="btn-imprimir-prontuario" class="btn btn-primary btn-sm">🖨️ Imprimir / Salvar PDF</button>
      </div>
      <div id="relatorio-preview-box" class="card" style="max-height:58vh;overflow-y:auto">
        ${buildReportHTML("")}
      </div>
      `
    );

    let currentHTML = buildReportHTML("");

    document.getElementById("btn-gerar-sintese-ia").addEventListener("click", async (e) => {
      if (!isBackendConfigured() || !navigator.onLine) {
        showToast("Conecte-se à internet com o Code.gs configurado para usar a IA.", "warning");
        return;
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Gerando síntese...";
      try {
        const res = await postToAppsScript({
          action: "ia_analisar",
          tipo: "prontuario_alta",
          model: APP_CONFIG.GROQ_MODEL,
          dados: { paciente: pac, anamneses, atendimentos: sessoes }
        });
        const an = (res && res.analysis) || {};
        const texto = [
          an.resumo_clinico,
          an.evolucao_quadro_algico_funcional,
          an.recomendacoes_alta_continuidade
        ]
          .filter(Boolean)
          .join(" ");
        currentHTML = buildReportHTML(texto);
        document.getElementById("relatorio-preview-box").innerHTML = currentHTML;
        showToast("Síntese clínica adicionada ao relatório!", "success");
      } catch (err) {
        showToast("Falha na IA: " + err.message, "warning");
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ Redigir Síntese de Alta com IA";
      }
    });

    document.getElementById("btn-imprimir-prontuario").addEventListener("click", () => {
      document.getElementById("print-area").innerHTML = currentHTML;
      window.print();
    });
  }

  /**
   * ==========================================================================
   * 11. UTILITÁRIOS CLÍNICOS, WHATSAPP, ROTAS, CANVAS E FORMATAÇÃO
   * ==========================================================================
   */

  function setupSignatureCanvas(canvasId) {
    const canvas = document.getElementById(canvasId);
    const ctx = canvas.getContext("2d");
    ctx.strokeStyle = "#002146";
    ctx.lineWidth = 2.2;
    ctx.lineCap = "round";

    let drawing = false;
    let dirty = false;

    const getPos = (evt) => {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
      const clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
      return {
        x: (clientX - rect.left) * scaleX,
        y: (clientY - rect.top) * scaleY
      };
    };

    const start = (evt) => {
      evt.preventDefault();
      drawing = true;
      dirty = true;
      const pos = getPos(evt);
      ctx.beginPath();
      ctx.moveTo(pos.x, pos.y);
    };

    const move = (evt) => {
      if (!drawing) return;
      evt.preventDefault();
      const pos = getPos(evt);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
    };

    const end = () => {
      drawing = false;
    };

    canvas.addEventListener("mousedown", start);
    canvas.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    canvas.addEventListener("touchstart", start, { passive: false });
    canvas.addEventListener("touchmove", move, { passive: false });
    canvas.addEventListener("touchend", end);

    return {
      clear() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        dirty = false;
      },
      hasDrawing() {
        return dirty;
      },
      toDataURL() {
        return canvas.toDataURL("image/png");
      }
    };
  }

  function getProfissional() {
    return state.tables.usuarios_profissional[0] || {
      id_registro: "PROF-PERFIL-001",
      nome: "Fisioterapeuta",
      crefito: "",
      valor_sessao_avulsa: 150,
      duracao_padrao_min: 50
    };
  }

  function findPaciente(id) {
    if (!id) return null;
    return state.tables.pacientes.find((p) => p.id_registro === id) || null;
  }

  function getActivePlanoForPaciente(pacienteId) {
    return (
      state.tables.planos_pacotes.find(
        (pl) => pl.paciente_id === pacienteId && pl.status !== "finalizado"
      ) || null
    );
  }

  function getPlanoProgress(plano) {
    const total = Math.max(1, parseNum(plano.qtd_sessoes_total) || 1);
    const linkedCount = state.tables.atendimentos.filter(
      (a) =>
        a.plano_id === plano.id_registro &&
        (a.status_agenda === "realizado" ||
          (a.status_agenda === "falta" && String(a.cobrar_falta) === "true"))
    ).length;
    const realizadas = Math.max(linkedCount, parseNum(plano.qtd_sessoes_realizadas) || 0);
    const restantes = Math.max(0, total - realizadas);
    const percent = Math.min(100, Math.round((realizadas / total) * 100));
    return { total, realizadas, restantes, percent };
  }

  async function refreshPlanoCounters(planoId) {
    await reloadStateFromLocalDB();
    const plano = state.tables.planos_pacotes.find((p) => p.id_registro === planoId);
    if (!plano) return;

    const total = Math.max(1, parseNum(plano.qtd_sessoes_total) || 1);
    const realizadas = state.tables.atendimentos.filter(
      (a) =>
        a.plano_id === planoId &&
        (a.status_agenda === "realizado" ||
          (a.status_agenda === "falta" && String(a.cobrar_falta) === "true"))
    ).length;

    await LocalDB.saveRecord(
      APP_CONFIG.TABLES.PLANOS,
      {
        ...plano,
        qtd_sessoes_realizadas: realizadas,
        status: realizadas >= total ? "finalizado" : "em_andamento"
      },
      true
    );
  }

  function pacienteHasPendencia(pacienteId) {
    const evolPend = state.tables.atendimentos.some(
      (a) =>
        a.paciente_id === pacienteId &&
        a.status_agenda === "realizado" &&
        a.status_evolucao !== "concluida"
    );
    if (evolPend) return true;

    const pagPend = state.tables.recebimentos.some(
      (r) => r.paciente_id === pacienteId && r.status !== "pago"
    );
    if (pagPend) return true;

    const pacoteFim = state.tables.planos_pacotes.some((pl) => {
      if (pl.paciente_id !== pacienteId || pl.tipo !== "pacote" || pl.status === "finalizado") {
        return false;
      }
      return getPlanoProgress(pl).restantes <= 2;
    });
    return pacoteFim;
  }

  function buildMapsUrl(pac) {
    if (pac.link_mapa && /^https?:\/\//i.test(pac.link_mapa.trim())) {
      return pac.link_mapa.trim();
    }
    const addr =
      pac.endereco_completo ||
      [pac.rua, pac.numero, pac.bairro, pac.cidade].filter(Boolean).join(", ");
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr || pac.bairro || "")}`;
  }

  function openWhatsAppDirect(phone, message) {
    const digits = String(phone || "").replace(/\D/g, "");
    if (!digits) {
      showToast("Cadastre o telefone/WhatsApp do paciente ou responsável.", "warning");
      return;
    }
    const fullPhone = digits.length <= 11 ? `55${digits}` : digits;
    const url = `https://wa.me/${fullPhone}?text=${encodeURIComponent(message || "")}`;
    window.open(url, "_blank", "noopener");
  }

  function sendWhatsAppTemplate(pac, chaveAtalho, extraVars = {}) {
    const tpl = state.tables.templates_config.find(
      (t) => t.tipo_template === "whatsapp" && t.chave_atalho === chaveAtalho
    );
    const prof = getProfissional();
    let msg = tpl
      ? tpl.conteudo
      : `Olá, {{nome}}! Já estou a caminho para nosso atendimento de fisioterapia.`;

    const vars = {
      nome: (pac.nome || "").split(" ")[0],
      chave_pix: prof.chave_pix || "",
      ...extraVars
    };

    Object.entries(vars).forEach(([k, v]) => {
      msg = msg.replace(new RegExp(`\\{\\{${k}\\}\\}`, "g"), String(v ?? ""));
    });

    openWhatsAppDirect(pac.telefone || pac.telefone_responsavel, msg);
  }

  function triggerFastReveal(el) {
    if (!el) return;
    el.classList.remove("fast-reveal");
    void el.offsetWidth;
    el.classList.add("fast-reveal");
  }

  function showToast(message, type = "info") {
    const container = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.classList.add("toast-leaving");
      setTimeout(() => el.remove(), 140);
    }, 3100);
  }

  // Helpers de Data, Moeda e String
  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function shiftDateISO(isoDate, deltaDays) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d + deltaDays);
    const ny = dt.getFullYear();
    const nm = String(dt.getMonth() + 1).padStart(2, "0");
    const nd = String(dt.getDate()).padStart(2, "0");
    return `${ny}-${nm}-${nd}`;
  }

  function getWeekBounds(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const dow = dt.getDay();
    const start = shiftDateISO(isoDate, -dow);
    const end = shiftDateISO(isoDate, 6 - dow);
    return { start, end };
  }

  function getPeriodRange(period) {
    const hoje = todayISO();
    if (period === "hoje") {
      return [hoje, hoje, `Hoje (${formatDateBR(hoje)})`];
    }
    if (period === "semana") {
      const { start, end } = getWeekBounds(hoje);
      return [start, end, `Semana (${formatDateBR(start)} a ${formatDateBR(end)})`];
    }
    const ym = hoje.slice(0, 7);
    return [`${ym}-01`, `${ym}-31`, `Mês Atual (${formatMonthShort(ym)})`];
  }

  function getLastNMonths(n) {
    const now = new Date();
    const res = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      res.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    }
    return res;
  }

  function formatMonthShort(ym) {
    if (!ym || !ym.includes("-")) return ym || "";
    const [y, m] = ym.split("-");
    const names = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
    return `${names[Math.max(0, Number(m) - 1)]}/${y.slice(2)}`;
  }

  function formatDateBR(iso) {
    if (!iso) return "-";
    const clean = String(iso).slice(0, 10);
    const parts = clean.split("-");
    if (parts.length !== 3) return clean;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }

  function formatDateTimeParts(dtStr) {
    if (!dtStr) return { date: "-", time: "--:--" };
    const s = String(dtStr);
    const datePart = formatDateBR(s.slice(0, 10));
    const timePart = s.length >= 16 ? s.slice(11, 16) : "00:00";
    return { date: datePart, time: timePart };
  }

  function calcAge(birthISO) {
    if (!birthISO) return "";
    const clean = String(birthISO).slice(0, 10);
    const [y, m, d] = clean.split("-").map(Number);
    if (!y) return "";
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) {
      age--;
    }
    return age >= 0 ? age : "";
  }

  function parseNum(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    if (!v) return 0;
    const n = parseFloat(String(v).replace(",", "."));
    return Number.isFinite(n) ? n : 0;
  }

  function formatBRL(val) {
    return parseNum(val).toLocaleString("pt-BR", {
      style: "currency",
      currency: "BRL"
    });
  }

  function getInitials(name) {
    const parts = String(name || "P").trim().split(/\s+/);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function formatStatusPaciente(st) {
    const map = { ativo: "Ativo", em_pausa: "Em Pausa", encerrado: "Alta / Encerrado" };
    return map[st] || "Ativo";
  }

  function formatStatusAgenda(st) {
    const map = {
      agendado: "Agendado",
      confirmado: "Confirmado",
      em_deslocamento: "A caminho",
      realizado: "Realizado",
      remarcado: "Remarcado",
      falta: "Falta"
    };
    return map[st] || "Agendado";
  }

  function slugify(str) {
    return String(str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
  }

  function escapeHTML(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  return {
    init,
    syncWithServer
  };
})();

window.addEventListener("DOMContentLoaded", () => {
  App.init();
});
