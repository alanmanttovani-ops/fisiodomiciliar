/**
 * ============================================================================
 * CONFIGURAÇÃO CENTRALIZADA WHITE-LABEL (config.js)
 * ============================================================================
 * Paleta oficial extraída diretamente da logo FISIO DOMICILIAR:
 * - Azul Marinho Principal ("FISIO" / Casa / Mão esq.): #002146
 * - Verde-Esmeralda / Teal ("DOMICILIAR" / Coluna / Arco): #09857D
 * - Azul Royal Movimento (Silhueta humana central): #015395
 * - Fundo limpo: #FFFFFF
 * ============================================================================
 */

const APP_CONFIG = {
  // Identidade visual e tema extraídos da logo oficial
  APP_NAME: "Fisio Domiciliar - Gestão Clínica",
  SHORT_NAME: "Fisio Domiciliar",
  APP_SLOGAN: "Cuidado • Movimento • Qualidade de Vida",
  APP_DESCRIPTION: "Prontuário eletrônico, agenda domiciliar, pacotes e financeiro Offline-First.",
  THEME_COLOR: "#002146",
  ACCENT_COLOR: "#09857D",
  SECONDARY_COLOR: "#015395",
  BACKGROUND_COLOR: "#FFFFFF",
  APP_VERSION: "1.2.0",

  // Pasta onde está a logo PNG original no Google Drive (resolução automática pelo Code.gs)
  LOGO_FOLDER_ID: "18dEZa9MMhbZJOdFaVJ7LJtOTc6wR2YVD",
  LOGO_DRIVE_URL: "https://drive.google.com/drive/folders/18dEZa9MMhbZJOdFaVJ7LJtOTc6wR2YVD",
  ICON_192_DRIVE_URL: "https://drive.google.com/drive/folders/18dEZa9MMhbZJOdFaVJ7LJtOTc6wR2YVD",
  ICON_512_DRIVE_URL: "https://drive.google.com/drive/folders/18dEZa9MMhbZJOdFaVJ7LJtOTc6wR2YVD",

  // Logo oficial FISIO DOMICILIAR pré-embutida em alta nitidez para carregamento instantâneo
  // (funciona 100% offline mesmo antes da primeira sincronização com o Google Drive)
  EMBEDDED_LOGO_DATA_URI: "data:image/png;base64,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",

  // Banco de dados no Google Sheets e pasta de armazenamento de anexos no Google Drive
  SPREADSHEET_ID: "10aG2kOGbl4aeK2ZiJgjAegIc0W7pqmMzKenwfEUKFcI",
  DRIVE_UPLOAD_FOLDER_ID: "18dEZa9MMhbZJOdFaVJ7LJtOTc6wR2YVD",

  // Substitua SEU_DEPLOYMENT_ID pela URL gerada ao implantar o Code.gs como App da Web
  APPS_SCRIPT_URL: "https://script.google.com/macros/s/AKfycbzxg06tU5gUSpGodDIRC1e5zfv_OVLyzBQrdmLp4bEOfsjTuEmdpz6OYCDzbJ6MUtir/exec",
  MAX_UPLOAD_MB: 5,

  // Chave primária universal (padrão AppSheet)
  ID_COLUMN_NAME: "id_registro",
  ID_PREFIX: "REG-",

  // Inteligência Artificial no backend (Groq via PropertiesService no Apps Script)
  GROQ_ENABLED: true,
  GROQ_MODEL: "openai/gpt-oss-120b",

  // Notificações Web Push (OneSignal)
  PUSH_ENABLED: false,
  ONESIGNAL_APP_ID: "",

  // Intervalo de sincronização automática em segundo plano (30 segundos)
  SYNC_INTERVAL_MS: 30000,

  // Mapa oficial das abas da planilha para consumo pelas camadas db.js e app.js
  TABLES: {
    PROFISSIONAL: "usuarios_profissional",
    PACIENTES: "pacientes",
    ANAMNESES: "anamneses",
    PLANOS: "planos_pacotes",
    ATENDIMENTOS: "atendimentos",
    RECEBIMENTOS: "recebimentos",
    DESPESAS: "despesas",
    ANEXOS: "anexos_paciente",
    TEMPLATES: "templates_config",
    PUSH_DEVICES: "dispositivos_push"
  },

  // Domínios padronizados do escopo de Fisioterapia Domiciliar
  DOMAIN_OPTIONS: {
    STATUS_PACIENTE: ["ativo", "em_pausa", "encerrado"],
    STATUS_AGENDA: ["agendado", "confirmado", "em_deslocamento", "realizado", "remarcado", "falta"],
    STATUS_EVOLUCAO: ["pendente", "concluida"],
    TIPOS_ATENDIMENTO: ["avaliacao", "avulso", "pacote"],
    FORMAS_PAGAMENTO: ["Pix", "Dinheiro", "Transferência", "Cartão"],
    CATEGORIAS_DESPESA: [
      { id: "deslocamento", label: "Deslocamento (Combustível, KM, Pedágio, Estacionamento, App)" },
      { id: "materiais", label: "Materiais Clínicos (Faixas, Luvas, Álcool, Eletrodos, Kinesio, Cremes)" },
      { id: "fixas_admin", label: "Fixas / Admin (CREFITO, Celular/Internet, Impostos, Cursos)" }
    ],
    TIPOS_ANEXO: ["exame", "laudo", "pedido_medico", "termo_consentimento", "outro"]
  }
};

/**
 * ============================================================================
 * UTILITÁRIOS DE GOOGLE DRIVE, IDENTIDADE VISUAL E GERAÇÃO DE UUID
 * ============================================================================
 */

const APP_UTILS = {
  LOGO_CACHE_KEY: "pwa_resolved_logo_file_id",

  /**
   * Extrai o FILE_ID de links de arquivo do Google Drive (.../d/ID/... ou ?id=ID).
   */
  extractDriveFileId(urlOrId) {
    if (!urlOrId || typeof urlOrId !== "string") return "";
    const trimmed = urlOrId.trim();

    if (/\/drive\/(u\/\d+\/)?folders\//i.test(trimmed)) {
      return "";
    }

    const matchPath = trimmed.match(/\/d\/([a-zA-Z0-9_-]{15,})/);
    if (matchPath && matchPath[1]) {
      return matchPath[1];
    }

    const matchQuery = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
    if (matchQuery && matchQuery[1]) {
      return matchQuery[1];
    }

    if (/^[a-zA-Z0-9_-]{20,}$/.test(trimmed) && trimmed !== APP_CONFIG.LOGO_FOLDER_ID) {
      return trimmed;
    }

    return "";
  },

  /**
   * Converte um link/ID do Google Drive para URL direta renderizável, usando
   * a logo oficial FISIO DOMICILIAR embutida caso ainda esteja offline ou sem sync.
   */
  getDriveRenderUrl(urlOrId) {
    const fileId = this.extractDriveFileId(urlOrId);
    if (fileId) {
      return `https://lh3.googleusercontent.com/d/${fileId}`;
    }

    try {
      const cachedLogoId = localStorage.getItem(this.LOGO_CACHE_KEY);
      if (cachedLogoId) {
        return `https://lh3.googleusercontent.com/d/${cachedLogoId}`;
      }
    } catch (_) {}

    return APP_CONFIG.EMBEDDED_LOGO_DATA_URI || this.getDefaultSvgLogoDataUri();
  },

  /**
   * Salva localmente o FILE_ID da logo PNG descoberta na pasta do Drive pelo Code.gs.
   */
  setResolvedLogoFromBackend(logoObj) {
    if (!logoObj || !logoObj.fileId) return;
    try {
      localStorage.setItem(this.LOGO_CACHE_KEY, logoObj.fileId);
    } catch (_) {}

    this.applyBrandIdentityToDom();

    if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: "CACHE_ASSET_URL",
        url: `https://lh3.googleusercontent.com/d/${logoObj.fileId}`
      });
    }
  },

  /**
   * Gera um identificador único universal (UUID v4) no cliente para cada lançamento.
   */
  generateRecordId(usePrefix = true) {
    let uuid = "";
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      uuid = crypto.randomUUID();
    } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const buf = new Uint8Array(16);
      crypto.getRandomValues(buf);
      buf[6] = (buf[6] & 0x0f) | 0x40;
      buf[8] = (buf[8] & 0x3f) | 0x80;
      const hex = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
      uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    } else {
      uuid = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
      });
    }
    return usePrefix && APP_CONFIG.ID_PREFIX ? `${APP_CONFIG.ID_PREFIX}${uuid}` : uuid;
  },

  /**
   * Fallback SVG nas cores exatas da logo (#002146 e #09857D).
   */
  getDefaultSvgLogoDataUri() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
      <rect width="192" height="192" rx="42" fill="#FFFFFF"/>
      <circle cx="96" cy="96" r="78" fill="none" stroke="${APP_CONFIG.ACCENT_COLOR}" stroke-width="10"/>
      <path d="M52 94L96 56l44 38" fill="none" stroke="${APP_CONFIG.THEME_COLOR}" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="102" cy="88" r="10" fill="${APP_CONFIG.SECONDARY_COLOR}"/>
      <path d="M78 128c14-18 26-30 40-48" fill="none" stroke="${APP_CONFIG.ACCENT_COLOR}" stroke-width="10" stroke-linecap="round"/>
    </svg>`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  },

  /**
   * Injeta toda a paleta da logo nas variáveis CSS (:root) e atualiza ícones e títulos.
   */
  applyBrandIdentityToDom() {
    if (typeof document === "undefined") return;

    document.title = APP_CONFIG.APP_NAME;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--theme-color", APP_CONFIG.THEME_COLOR);
    rootStyle.setProperty("--accent-color", APP_CONFIG.ACCENT_COLOR || "#09857D");
    rootStyle.setProperty("--secondary-color", APP_CONFIG.SECONDARY_COLOR || "#015395");
    rootStyle.setProperty("--bg-color", APP_CONFIG.BACKGROUND_COLOR || "#FFFFFF");

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", APP_CONFIG.THEME_COLOR);

    const appleTitle = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (appleTitle) appleTitle.setAttribute("content", APP_CONFIG.SHORT_NAME);

    const logoUrl = this.getDriveRenderUrl(APP_CONFIG.LOGO_DRIVE_URL);
    const fallbackUrl = APP_CONFIG.EMBEDDED_LOGO_DATA_URI || this.getDefaultSvgLogoDataUri();
    const icon192Url = this.extractDriveFileId(APP_CONFIG.ICON_192_DRIVE_URL)
      ? this.getDriveRenderUrl(APP_CONFIG.ICON_192_DRIVE_URL)
      : logoUrl;

    document.querySelectorAll("[data-brand-logo]").forEach((imgEl) => {
      imgEl.onerror = () => {
        if (imgEl.src !== fallbackUrl) imgEl.src = fallbackUrl;
      };
      imgEl.src = logoUrl;
      imgEl.alt = APP_CONFIG.SHORT_NAME;
    });

    const appleIcon = document.querySelector('link[rel="apple-touch-icon"]');
    if (appleIcon) appleIcon.href = icon192Url;

    const favicon = document.querySelector('link[rel="icon"]');
    if (favicon) favicon.href = icon192Url;
  }
};

if (typeof window !== "undefined") {
  window.APP_CONFIG = APP_CONFIG;
  window.APP_UTILS = APP_UTILS;
  window.addEventListener("DOMContentLoaded", () => APP_UTILS.applyBrandIdentityToDom());
}
