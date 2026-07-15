const { 
    default: makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage
} = require("@whiskeysockets/baileys");

const pino     = require("pino");
const qrcode   = require("qrcode-terminal");
const ytSearch = require("yt-search");
const fs       = require("fs");
const path     = require("path");
const https    = require("https");
const http     = require("http");
const axios    = require("axios");
const { spawn } = require("child_process");
require("dotenv").config();

const { startMenuText, botMenuText, menuImagePath, hasMenuImage } = require("./menu/menu");
const {
    getDocumentType,
    hasAiConfig,
    responderPreguntaIa,
    generarDocumentoAcademico,
} = require("./lib/ai-service");
const {
    crearDocumentoWord,
    documentoATexto,
} = require("./lib/docx-service");
const {
    crearDocumentoPptx,
} = require("./lib/pptx-service");

const IS_WINDOWS = process.platform === "win32";
const DATA_DIR = process.env.DATA_DIR || __dirname;
const AUTH_DIR = process.env.AUTH_DIR || path.join(DATA_DIR, "sesion");

// ─── Carpeta temporal ─────────────────────────────────────────────────────────
const TMP = process.env.TMP_DIR || path.join(DATA_DIR, "tmp");
if (!fs.existsSync(TMP)) fs.mkdirSync(TMP, { recursive: true });

// ─── Binarios multiplataforma ─────────────────────────────────────────────────
function resolverBinario(nombre, nombreWindows) {
    const envName = `${nombre.toUpperCase().replace(/-/g, "_")}_PATH`;
    if (process.env[envName]) return process.env[envName];

    const localWindows = path.join(__dirname, nombreWindows);
    if (IS_WINDOWS && fs.existsSync(localWindows)) return localWindows;

    const localLinux = path.join(__dirname, nombre);
    if (!IS_WINDOWS && fs.existsSync(localLinux)) return localLinux;

    return nombre;
}

const YTDLP = resolverBinario("yt-dlp", "yt-dlp.exe");
const FFMPEG = resolverBinario("ffmpeg", "ffmpeg.exe");

function tieneRutaLocalOBsoluta(binario) {
    return path.isAbsolute(binario) || binario.includes("/") || binario.includes("\\");
}

// Ejecuta yt-dlp usando spawn sin depender de .exe de Windows.
function runYtdlp(args, timeoutMs = 180_000) {
    const extraArgs = [];
    if (tieneRutaLocalOBsoluta(FFMPEG)) {
        extraArgs.push("--ffmpeg-location", fs.existsSync(FFMPEG) ? path.dirname(FFMPEG) : FFMPEG);
    }
    extraArgs.push("--js-runtimes", "node");
    const finalArgs = [...extraArgs, ...args];

    return new Promise((resolve, reject) => {
        const proc = spawn(YTDLP, finalArgs, {
            windowsHide: true,
            shell: false,
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", d => { stdout += d.toString(); });
        proc.stderr.on("data", d => { stderr += d.toString(); });
        const timer = setTimeout(() => {
            proc.kill();
            reject(new Error("Timeout yt-dlp"));
        }, timeoutMs);
        proc.on("close", code => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout);
            else reject(new Error(stderr.slice(-1000) || `yt-dlp salió con código ${code}`));
        });
        proc.on("error", err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

function ytdlpDisponible() {
    return !tieneRutaLocalOBsoluta(YTDLP) || fs.existsSync(YTDLP);
}

// ─── Sesiones activas ─────────────────────────────────────────────────────────
const sesiones = new Map();
let reconectando = false;
let tiktokMonitorTimer = null;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_FILE = path.join(DATA_DIR, "bot-config.json");
const TIKTOK_STATE_FILE = path.join(DATA_DIR, "tiktok-state.json");
const TIKTOK_CHECK_MS = 5 * 60_000;
const BOT_NAME = "JABESHT - BOT";
const BOT_HEADER = `*${BOT_NAME}*`;
const DEFAULT_DNI_API_URL = "https://api.verificape.com/v2/dni/{dni}";

function cargarConfig() {
    try {
        if (!fs.existsSync(CONFIG_FILE)) return {};
        return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    } catch (err) {
        console.error("Error leyendo config:", err.message);
        return {};
    }
}

function guardarConfig(config) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

const botConfig = cargarConfig();

function cargarEstadoTiktok() {
    try {
        if (!fs.existsSync(TIKTOK_STATE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TIKTOK_STATE_FILE, "utf8"));
    } catch (err) {
        console.error("Error leyendo estado TikTok:", err.message);
        return {};
    }
}

function guardarEstadoTiktok(estado) {
    fs.writeFileSync(TIKTOK_STATE_FILE, JSON.stringify(estado, null, 2));
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── BIENVENIDA / DESPEDIDA — CONFIGURACIÓN Y UTILIDADES ─────────────────────
// ═══════════════════════════════════════════════════════════════════════════

const GRUPOS_DB_DIR  = path.join(DATA_DIR, "database");
const GRUPOS_DB_FILE = path.join(GRUPOS_DB_DIR, "grupos.json");
const DEFAULT_PROFILE = path.join(__dirname, "default-profile.jpg");

const contactsCache = new Map();

function cachearContacto(contact) {
    if (!contact || !contact.id) return;
    const cleanId = contact.id.split(":")[0];
    const current = contactsCache.get(cleanId) || {};
    contactsCache.set(cleanId, { ...current, ...contact });
    
    if (contact.phoneNumber) {
        const phoneJid = contact.phoneNumber.split(":")[0];
        const currentPhone = contactsCache.get(phoneJid) || {};
        contactsCache.set(phoneJid, { ...currentPhone, ...contact });
        // Vincular LID con número de teléfono
        contactsCache.set(cleanId + "_phone", phoneJid);
        contactsCache.set(phoneJid + "_lid", cleanId);
    }
}

function obtenerNombreContacto(jid) {
    if (!jid) return null;
    const cleanId = jid.split(":")[0];
    const contact = contactsCache.get(cleanId);
    if (contact) {
        return contact.notify || contact.name || contact.verifiedName || null;
    }
    return null;
}

function cargarLidMappings() {
    try {
        if (!fs.existsSync(AUTH_DIR)) return;
        const files = fs.readdirSync(AUTH_DIR);
        let count = 0;
        for (const file of files) {
            if (file.startsWith("lid-mapping-") && file.endsWith(".json")) {
                if (file.endsWith("_reverse.json")) {
                    const lid = file.substring("lid-mapping-".length, file.length - "_reverse.json".length);
                    const filepath = path.join(AUTH_DIR, file);
                    const content = JSON.parse(fs.readFileSync(filepath, "utf8"));
                    if (content) {
                        const phone = content.split("@")[0];
                        contactsCache.set(lid + "@lid_phone", phone + "@s.whatsapp.net");
                        contactsCache.set(phone + "@s.whatsapp.net_lid", lid + "@lid");
                        count++;
                    }
                } else {
                    const phone = file.substring("lid-mapping-".length, file.length - ".json".length);
                    const filepath = path.join(AUTH_DIR, file);
                    const content = JSON.parse(fs.readFileSync(filepath, "utf8"));
                    if (content) {
                        const lid = content;
                        contactsCache.set(lid + "@lid_phone", phone + "@s.whatsapp.net");
                        contactsCache.set(phone + "@s.whatsapp.net_lid", lid + "@lid");
                        count++;
                    }
                }
            }
        }
        if (count > 0) {
            console.log(`✅ Cargados ${count} mapeos de LID desde el directorio de sesión.`);
        }
    } catch (err) {
        console.error("Error cargando lid-mappings:", err.message);
    }
}

// Cargar mapeos al inicializar
cargarLidMappings();

if (!fs.existsSync(GRUPOS_DB_DIR)) fs.mkdirSync(GRUPOS_DB_DIR, { recursive: true });
if (!fs.existsSync(GRUPOS_DB_FILE)) fs.writeFileSync(GRUPOS_DB_FILE, JSON.stringify({}, null, 2));

// Owners autorizados a usar comandos de administración del bot
const OWNERS = [
    "51957211832",
    // Agregar más colaboradores aquí
    // "51999999999",
    // "51988888888"
];

function cargarGrupos() {
    try {
        if (!fs.existsSync(GRUPOS_DB_FILE)) {
            fs.writeFileSync(GRUPOS_DB_FILE, JSON.stringify({}, null, 2));
        }
        return JSON.parse(fs.readFileSync(GRUPOS_DB_FILE, "utf-8"));
    } catch (err) {
        console.error("Error cargando grupos.json:", err.message);
        return {};
    }
}

function guardarGrupos(data) {
    try {
        fs.writeFileSync(GRUPOS_DB_FILE, JSON.stringify(data, null, 2));
    } catch (err) {
        console.error("Error guardando grupos.json:", err.message);
    }
}

function obtenerConfigGrupo(jid) {
    const grupos = cargarGrupos();
    if (!grupos[jid]) {
        grupos[jid] = { bienvenida: true, despedida: true };
        guardarGrupos(grupos);
    }
    return grupos[jid];
}

function actualizarConfigGrupo(jid, campo, valor) {
    const grupos = cargarGrupos();
    if (!grupos[jid]) grupos[jid] = { bienvenida: true, despedida: true };
    grupos[jid][campo] = valor;
    guardarGrupos(grupos);
}

function esOwner(jid) {
    if (!jid) return false;
    let numero = jid.split("@")[0].split(":")[0];

    // Si es un LID, intentamos obtener su número de teléfono real desde la caché
    if (jid.endsWith("@lid")) {
        const phoneJid = contactsCache.get(jid.split(":")[0] + "_phone");
        if (phoneJid) {
            numero = phoneJid.split("@")[0];
        }
    }

    return OWNERS.includes(numero);
}

async function esAdminGrupo(sock, groupJid, participantJid) {
    try {
        const metadata = await sock.groupMetadata(groupJid);
        const participantJidSinDevice = participantJid.split(":")[0];

        // Buscamos si coincide directamente
        let participante = metadata.participants.find(p => p.id.split(":")[0] === participantJidSinDevice);

        // Si no coincide y es un LID, intentamos buscar con la equivalencia de número
        if (!participante) {
            const phoneJid = contactsCache.get(participantJidSinDevice + "_phone");
            if (phoneJid) {
                participante = metadata.participants.find(p => p.id.split(":")[0] === phoneJid);
            }
        }

        return !!(participante && (participante.admin === "admin" || participante.admin === "superadmin"));
    } catch (err) {
        console.error("Error verificando admin:", err.message);
        return false;
    }
}

async function descargarImagen(url) {
    const response = await axios.get(url, { responseType: "arraybuffer" });
    return Buffer.from(response.data);
}

async function obtenerFotoBuffer(sock, jid) {
    try {
        // sock.profilePictureUrl puede colgarse sin lanzar error (especialmente
        // con JIDs @lid), por eso se envuelve con timeout explícito.
        const url = await conTimeout(sock.profilePictureUrl(jid, "image"), 8_000, "profilePictureUrl");
        const buffer = await conTimeout(descargarImagen(url), 8_000, "descargarImagen");
        if (buffer && buffer.length > 0) return buffer;
    } catch (err) {
        console.log(`ℹ️ Sin foto de perfil para ${jid} (${err.message}), usando imagen por defecto.`);
    }

    if (fs.existsSync(DEFAULT_PROFILE)) {
        try {
            const bufferDefault = fs.readFileSync(DEFAULT_PROFILE);
            if (bufferDefault && bufferDefault.length > 0) {
                return bufferDefault;
            }
        } catch (err2) {
            console.error("Error leyendo default-profile.jpg:", err2.message);
        }
    }
    return null;
}

// ── Utilidad: promesa con timeout, para que un sendMessage colgado no deje
//    la función esperando para siempre sin lanzar error visible en consola.
function conTimeout(promesa, ms, etiqueta) {
    return Promise.race([
        promesa,
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error(`Timeout (${ms}ms) en: ${etiqueta}`)), ms);
        }),
    ]);
}

// ── Normaliza un participante del evento group-participants.update.
//    Devuelve AMBOS datos porque cumplen roles distintos:
//    - mentionJid: identificador real que WhatsApp usa para ese participante
//      en el grupo (puede ser @lid o @s.whatsapp.net). Se debe usar en "mentions"
//      y para pedir la foto de perfil, o Baileys puede colgarse sin dar error.
//    - numero: número de teléfono legible, solo para mostrar en el texto (@numero).
function normalizarParticipante(participante) {
    if (typeof participante === "string") {
        return { mentionJid: participante, numero: participante.split("@")[0].split(":")[0] };
    }
    if (participante && typeof participante === "object") {
        const mentionJid = participante.id || participante.jid || participante.participant || participante.phoneNumber || null;
        const numeroJid = participante.phoneNumber || participante.id || participante.jid || participante.participant || null;
        if (!mentionJid) return null;
        const rawNumero = numeroJid ? numeroJid.split("@")[0] : mentionJid.split("@")[0];
        return {
            mentionJid,
            numero: rawNumero.split(":")[0],
        };
    }
    return null;
}

async function enviarBienvenida(sock, groupJid, participante) {
    const { mentionJid, numero } = participante;
    const nombre = obtenerNombreContacto(mentionJid) || obtenerNombreContacto(numero + "@s.whatsapp.net");
    const saludoNombre = nombre ? `*${nombre}* (@${numero})` : `@${numero}`;
    const caption = `👋 ${saludoNombre}\n\n🔥💜🏍️ BIENVENIDO HERMAN@ RUTERO A ALMAS RODANTES 🏍️💜🔥\n\nEsperamos que disfrutes del grupo.\n\n📢 Presentarte por favor.\n\n💜 ¡Bienvenido a la familia!`;

    try {
        const buffer = await obtenerFotoBuffer(sock, mentionJid);
        const payload = buffer
            ? { image: buffer, caption, mentions: [mentionJid] }
            : { text: caption, mentions: [mentionJid] };
        await conTimeout(sock.sendMessage(groupJid, payload), 15_000, "enviarBienvenida");
    } catch (err) {
        console.error("Error enviando bienvenida:", err.message);
        try {
            await conTimeout(
                sock.sendMessage(groupJid, { text: caption, mentions: [mentionJid] }),
                15_000,
                "enviarBienvenida-fallback"
            );
        } catch (err2) {
            console.error("Error en fallback de bienvenida:", err2.message);
        }
    }
}

async function enviarDespedida(sock, groupJid, participante) {
    const { mentionJid, numero } = participante;
    const nombre = obtenerNombreContacto(mentionJid) || obtenerNombreContacto(numero + "@s.whatsapp.net");
    const saludoNombre = nombre ? `*${nombre}* (@${numero})` : `@${numero}`;
    const caption = `😔 ${saludoNombre}\n\n🔥💜🏍️ ALMAS RODANTES 🏍️💜🔥\n\nGracias por haber formado parte del grupo.\n\n🏍️ Te deseamos muchos kilómetros seguros.\n\n💜 ¡Hasta pronto!`;

    try {
        const buffer = await obtenerFotoBuffer(sock, mentionJid);
        const payload = buffer
            ? { image: buffer, caption, mentions: [mentionJid] }
            : { text: caption, mentions: [mentionJid] };
        await conTimeout(sock.sendMessage(groupJid, payload), 15_000, "enviarDespedida");
    } catch (err) {
        console.error("Error enviando despedida:", err.message);
        try {
            await conTimeout(
                sock.sendMessage(groupJid, { text: caption, mentions: [mentionJid] }),
                15_000,
                "enviarDespedida-fallback"
            );
        } catch (err2) {
            console.error("Error en fallback de despedida:", err2.message);
        }
    }
}

async function revelarMediaComando(sock, jid, msg) {
    const mediaMsg = obtenerMensajeMedia(msg);
    if (!mediaMsg) {
        await sock.sendMessage(jid, { text: "Responde (cita) a una foto o video de una sola vista con *.ver*." });
        return;
    }

    try {
        const buffer = await downloadMediaMessage(
            mediaMsg,
            "buffer",
            {},
            { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
        );

        const esVideo = !!mediaMsg.message?.videoMessage;
        if (esVideo) {
            await sock.sendMessage(jid, { video: buffer, caption: "👁️ Video revelado" });
        } else {
            await sock.sendMessage(jid, { image: buffer, caption: "👁️ Foto revelada" });
        }
    } catch (err) {
        console.error("Error .ver:", err.message);
        await sock.sendMessage(jid, { text: "No pude recuperar el contenido. Puede que ya haya expirado." });
    }
}

function ponerMarcaBot(texto) {
    if (typeof texto !== "string" || texto.startsWith(BOT_HEADER) || texto.includes(BOT_NAME)) return texto;
    return `${BOT_HEADER}\n\n${texto}`;
}

function activarMarcaBot(sock) {
    const enviarOriginal = sock.sendMessage.bind(sock);
    sock.sendMessage = (jid, contenido, opciones) => {
        const marcado = { ...contenido };
        if (typeof marcado.text === "string") marcado.text = ponerMarcaBot(marcado.text);
        if (typeof marcado.caption === "string") marcado.caption = ponerMarcaBot(marcado.caption);
        return enviarOriginal(jid, marcado, opciones);
    };
}

function iniciarHealthServer() {
    const port = process.env.PORT;
    if (!port) return;

    const server = http.createServer((req, res) => {
        if (req.url === "/health" || req.url === "/") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                ok: true,
                bot: BOT_NAME,
                platform: process.platform,
                uptime: process.uptime(),
            }));
            return;
        }

        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
    });

    server.listen(Number(port), "0.0.0.0", () => {
        console.log(`🌐 Health server escuchando en puerto ${port}`);
    });
}

function configurarApagadoLimpio() {
    const apagar = (signal) => {
        console.log(`Recibido ${signal}. Cerrando monitores...`);
        detenerMonitorTiktok();
        process.exit(0);
    };

    process.once("SIGTERM", () => apagar("SIGTERM"));
    process.once("SIGINT", () => apagar("SIGINT"));
}

// ─── Bot ──────────────────────────────────────────────────────────────────────
async function startBot() {
    console.log("🚀 INICIANDO BOT...");

    console.log(`🖥️  Plataforma: ${process.platform}`);
    console.log(`📁 DATA_DIR: ${DATA_DIR}`);
    console.log(`🔐 AUTH_DIR: ${AUTH_DIR}`);
    console.log(`▶ yt-dlp: ${YTDLP}`);
    console.log(`▶ ffmpeg: ${FFMPEG}`);

    if (!ytdlpDisponible()) {
        console.warn("⚠️  NO se encontró yt-dlp. En Linux instala yt-dlp o define YT_DLP_PATH.");
    } else if (process.env.YTDLP_AUTO_UPDATE === "true") {
        try {
            await runYtdlp(["-U"]);
            console.log("✅ yt-dlp actualizado.");
        } catch (err) {
            console.log("ℹ️  yt-dlp no pudo actualizarse:", err.message);
        }
    }

    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: "silent" }),
        keepAliveIntervalMs: 30_000,
    });
    activarMarcaBot(sock);

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("contacts.upsert", (newContacts) => {
        for (const contact of newContacts) {
            cachearContacto(contact);
        }
    });

    sock.ev.on("contacts.update", (updates) => {
        for (const update of updates) {
            cachearContacto(update);
        }
    });

    sock.ev.on("connection.update", (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            console.log("\n📱 Escanea este QR:\n");
            qrcode.generate(qr, { small: true });
        }
        if (connection === "open") {
            reconectando = false;
            console.log("✅ BOT CONECTADO:", sock.user?.id);
            iniciarMonitorTiktok(sock);
        }
        if (connection === "close") {
            detenerMonitorTiktok();
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code === DisconnectReason.loggedOut) {
                console.log("⚠️  Sesión cerrada. Borra /auth y reinicia.");
            } else if (!reconectando) {
                reconectando = true;
                console.log("🔄 Reconectando en 5s...");
                setTimeout(() => { reconectando = false; startBot(); }, 5000);
            }
        }
    });

    // ── Bienvenida / Despedida al entrar o salir del grupo ───────────────────
    sock.ev.on("group-participants.update", async ({ id: groupJid, participants, action }) => {
        console.log(`🔔 group-participants.update recibido -> grupo: ${groupJid} | accion: ${action}`);
        console.log("🔍 Participantes crudos:", JSON.stringify(participants));
        
        // Cachear participantes crudos para asociar LID a teléfono
        for (const p of participants) {
            if (p && typeof p === "object") {
                cachearContacto(p);
            }
        }

        try {
            const config = obtenerConfigGrupo(groupJid);
            console.log(`🔧 Config del grupo ${groupJid}:`, config);

            const participantesNormalizados = participants
                .map(normalizarParticipante)
                .filter(Boolean);
            console.log("✅ Participantes normalizados a usar:", participantesNormalizados);

            if (action === "add" && config.bienvenida !== false) {
                console.log("👋 Enviando bienvenida...");
                for (const participante of participantesNormalizados) {
                    await enviarBienvenida(sock, groupJid, participante);
                    console.log(`✅ Bienvenida procesada para ${participante.numero}`);
                }
            } else if ((action === "remove" || action === "leave") && config.despedida !== false) {
                console.log("😔 Enviando despedida...");
                for (const participante of participantesNormalizados) {
                    await enviarDespedida(sock, groupJid, participante);
                    console.log(`✅ Despedida procesada para ${participante.numero}`);
                }
            } else {
                console.log(`ℹ️ No se envía nada. action="${action}" bienvenida=${config.bienvenida} despedida=${config.despedida}`);
            }
        } catch (err) {
            console.error("❌ Error en group-participants.update:", err.message);
        }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (type !== "notify") return;
        const msg = messages[0];

        // Cachear pushName si está disponible
        if (msg.pushName) {
            const senderJid = msg.key.participant || msg.key.remoteJid;
            if (senderJid) {
                cachearContacto({ id: senderJid, notify: msg.pushName });
            }
        }

        if (!msg.message || msg.key.fromMe) return;

        const jid  = msg.key.remoteJid;
        const senderJid = msg.key.participant || msg.key.remoteJid;
        const cleanSender = senderJid.split(":")[0];
        const key = `${jid}_${cleanSender}`;

        const rawText = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption || ""
        ).trim();
        const text = rawText.toLowerCase();

        if (!text) return;
        console.log(`📩 [${jid.split("@")[0]}]: ${text}`);

        // ── Sesión activa ────────────────────────────────────────────────────
        if (sesiones.has(key)) {
            const sesion = sesiones.get(key);

            if (sesion.tipo === "lista") {
                const num = parseInt(text);
                if (!isNaN(num) && num >= 1 && num <= sesion.datos.length) {
                    const elegido = sesion.datos[num - 1];
                    sesiones.delete(key);
                    await preguntarFormato(sock, jid, elegido, cleanSender);
                } else {
                    sesiones.delete(key);
                    await sock.sendMessage(jid, { text: "↩️ Búsqueda cancelada." });
                }
                return;
            }

            if (sesion.tipo === "formato") {
                const { url, title, duracion } = sesion.datos;
                if (text === "1" || text === "mp3" || text === "audio") {
                    sesiones.delete(key);
                    await sock.sendMessage(jid, { text: "⏳ Descargando *MP3*..." });
                    await descargarAudio(sock, jid, url, title, duracion);
                } else if (text === "2" || text === "mp4" || text === "video") {
                    sesiones.delete(key);
                    await sock.sendMessage(jid, { text: "⏳ Descargando *MP4*..." });
                    await descargarVideo(sock, jid, url, title);
                } else {
                    sesiones.delete(key);
                    await sock.sendMessage(jid, { text: "↩️ Cancelado." });
                }
                return;
            }
        }

        // ── Comandos ─────────────────────────────────────────────────────────

        if (text === "hola" || text === "!start") {
            const message = hasMenuImage
                ? { image: fs.readFileSync(menuImagePath), caption: startMenuText }
                : { text: startMenuText };
            await sock.sendMessage(jid, message);
            return;
        }

        if (text === "!menu" || text === "!ayuda") {
            const message = hasMenuImage
                ? { image: fs.readFileSync(menuImagePath), caption: botMenuText }
                : { text: botMenuText };
            await sock.sendMessage(jid, message);
            return;
        }

        // ── Comandos de administración de bienvenida / despedida ────────────
        if (jid.endsWith("@g.us") && [".bienvenida on", ".bienvenida off", ".despedida on", ".despedida off"].includes(text)) {
            const senderJid = msg.key.participant || msg.key.remoteJid;
            const permitido = esOwner(senderJid) || await esAdminGrupo(sock, jid, senderJid);

            if (!permitido) {
                await sock.sendMessage(jid, { text: "❌ Solo administradores u owners pueden usar este comando." });
                return;
            }

            if (text === ".bienvenida on") {
                actualizarConfigGrupo(jid, "bienvenida", true);
                await sock.sendMessage(jid, { text: "✅ Bienvenida *activada* en este grupo." });
            } else if (text === ".bienvenida off") {
                actualizarConfigGrupo(jid, "bienvenida", false);
                await sock.sendMessage(jid, { text: "🚫 Bienvenida *desactivada* en este grupo." });
            } else if (text === ".despedida on") {
                actualizarConfigGrupo(jid, "despedida", true);
                await sock.sendMessage(jid, { text: "✅ Despedida *activada* en este grupo." });
            } else if (text === ".despedida off") {
                actualizarConfigGrupo(jid, "despedida", false);
                await sock.sendMessage(jid, { text: "🚫 Despedida *desactivada* en este grupo." });
            }
            return;
        }

        // ── Comando .ver: revelar foto/video de una sola vista citado ────────
        if (text === ".ver") {
            await revelarMediaComando(sock, jid, msg);
            return;
        }

        if (text === ".creador" || text === "!creador") {
            await sock.sendMessage(jid, {
                text: `*Creditos del bot*\n\n*Creador:* Jared Crz\n*WhatsApp:* wa.me/51957211832\n\n*Colaborador:* YO \n*WhatsApp:* wa.me/519xxxxxxx`
            });
            return;
        }

        if (/^!ia(\s|$)/.test(text)) {
            const pregunta = rawText.replace(/^!ia/i, "").trim();
            await responderIaComando(sock, jid, pregunta);
            return;
        }

        const comandoDocumentoIa = detectarComandoDocumentoIa(text);
        if (comandoDocumentoIa) {
            const tema = rawText.replace(new RegExp(`^!${comandoDocumentoIa.tipo}(?:-(?:pptx?)|\\s+pptx?)?`, "i"), "").trim();
            await generarDocumentoIaComando(sock, jid, comandoDocumentoIa.tipo, tema, comandoDocumentoIa.formato);
            return;
        }

        if (text === "!ping") {
            await sock.sendMessage(jid, { text: crearMensajePing(msg) });
            return;
        }

        if (text === "!estado") {
            await sock.sendMessage(jid, { text: crearMensajeEstado() });
            return;
        }

        if (/^!dni(\s|$)/.test(text)) {
            const dni = rawText.replace(/^!dni/i, "").trim();
            await consultarDniComando(sock, jid, dni);
            return;
        }

        if (text === "!s" || text === "!sticker") {
            await crearStickerComando(sock, jid, msg);
            return;
        }



        if (text.startsWith("!activartiktok")) {
            if (!jid.endsWith("@g.us")) {
                await sock.sendMessage(jid, { text: "Este comando debes usarlo dentro del grupo de WhatsApp donde quieres recibir los avisos de TikTok." });
                return;
            }

            const usuario = limpiarUsuarioTiktok(text.replace("!activartiktok", "").trim());
            if (!usuario) {
                await sock.sendMessage(jid, { text: "Uso: *!activartiktok @usuario*\nEjemplo: *!activartiktok @tiktok*" });
                return;
            }

            botConfig.tiktokGroupJid = jid;
            botConfig.tiktokUsername = usuario;
            guardarConfig(botConfig);

            detenerMonitorTiktok();
            await inicializarEstadoTiktok(usuario);
            iniciarMonitorTiktok(sock);

            await sock.sendMessage(jid, {
                text: `Listo. Este grupo recibira avisos cuando *@${usuario}* publique un video nuevo en TikTok.\nhttps://www.tiktok.com/@${usuario}`
            });
            return;
        }

        if (text === "!vertiktok") {
            if (!botConfig.tiktokUsername) {
                await sock.sendMessage(jid, { text: "Aun no hay usuario de TikTok configurado. Usa *!activartiktok @usuario* dentro del grupo." });
                return;
            }

            try {
                const video = await obtenerUltimoVideoTiktok(botConfig.tiktokUsername);
                await sock.sendMessage(jid, { text: crearMensajeTiktok(video) });
            } catch (err) {
                console.error("Error !vertiktok:", err.message);
                await sock.sendMessage(jid, { text: "No pude revisar TikTok ahora. Intenta de nuevo en unos minutos." });
            }
            return;
        }

        if (text.startsWith("!yt ") || text.startsWith("!video ") || text.startsWith("!fb ") || text.startsWith("!facebook ") || text.startsWith("!tiktok ") || text.startsWith("!tt ")) {
            const url = extraerUrlComando(rawText);
            if (!esUrlDescargable(url)) {
                await sock.sendMessage(jid, { text: "❌ URL inválida. Usa un enlace de YouTube, TikTok o Facebook." });
                return;
            }
            try {
                const info = await obtenerInfoVideo(url);
                if (info.isTiktok && (info.esFoto || info.esCarrusel)) {
                    await descargarImagenesTiktok(sock, jid, url, info.title, info.imagenes);
                } else {
                    await preguntarFormato(sock, jid, info, cleanSender);
                }
            } catch (err) {
                console.error("Error descarga por URL:", err.message);

                const isTiktok = esUrlTiktok(url);
                const errorMsg = String(err.message || "").toLowerCase();

                if (isTiktok && (esErrorFotoTiktok(errorMsg, url) || errorMsg.includes("image"))) {
                    try {
                        await descargarImagenesTiktok(sock, jid, url, "TikTok");
                    } catch (err2) {
                        console.error("Error descargarImagenesTiktok:", err2.message);
                        await sock.sendMessage(jid, { text: "❌ No pude descargar las imágenes. Puede ser privado, restringido o el enlace está inválido." });
                    }
                } else {
                    await sock.sendMessage(jid, { text: "❌ No pude obtener info de ese video. Puede ser privado, restringido o requerir iniciar sesión." });
                }
            }
            return;
        }

        if (text.startsWith("!play ")) {
            const query = text.slice(8).trim();
            if (!query) {
                await sock.sendMessage(jid, { text: "❌ Escribe qué buscar. Ej: *!buscar bohemian rhapsody*" });
                return;
            }
            await buscarMejor(sock, jid, query, cleanSender);
            return;
        }

        if (text.startsWith("!lista ")) {
            const query = text.slice(7).trim();
            if (!query) {
                await sock.sendMessage(jid, { text: "❌ Escribe qué buscar. Ej: *!lista bad bunny*" });
                return;
            }
            await mostrarLista(sock, jid, query, cleanSender);
            return;
        }
    });
}

// ─── Obtener info de video con yt-dlp ─────────────────────────────────────────
function detectarComandoDocumentoIa(text) {
    const match = text.match(/^!(monografia|ensayo|resumen|exposicion|introduccion|conclusion|objetivos)(?:-(pptx?)|\s+(pptx?))?(?=\s|$)/i);
    if (!match) return null;
    return {
        tipo: match[1].toLowerCase(),
        formato: match[2] || match[3] ? "pptx" : "docx",
    };
}

async function responderIaComando(sock, jid, pregunta) {
    if (!pregunta) {
        await sock.sendMessage(jid, { text: "Uso: *!ia pregunta*\nEjemplo: *!ia Que es la inteligencia artificial?*" });
        return;
    }

    if (!hasAiConfig()) {
        await sock.sendMessage(jid, { text: "La IA aun no esta configurada. Define *GEMINI_API_KEY* u *OPENAI_API_KEY* en el archivo .env." });
        return;
    }

    try {
        console.log("IA: respondiendo pregunta");
        await sock.sendMessage(jid, { text: "Pensando respuesta con IA..." });
        const respuesta = await responderPreguntaIa(pregunta);
        await enviarTextoLargo(sock, jid, respuesta);
    } catch (err) {
        console.error("Error !ia:", obtenerDetalleErrorIa(err));
        await sock.sendMessage(jid, { text: crearMensajeErrorIa(err) });
    }
}

async function generarDocumentoIaComando(sock, jid, tipo, tema, formato = "docx") {
    const config = getDocumentType(tipo);
    if (!config) return;

    if (!tema) {
        const comandoEjemplo = formato === "pptx" ? `!${tipo}-pptx` : `!${tipo}`;
        await sock.sendMessage(jid, { text: `Uso: *${comandoEjemplo} tema*\nEjemplo: *${comandoEjemplo} La inteligencia artificial*` });
        return;
    }

    if (!hasAiConfig()) {
        await sock.sendMessage(jid, { text: "La IA aun no esta configurada. Define *GEMINI_API_KEY* u *OPENAI_API_KEY* en el archivo .env." });
        return;
    }

    let archivo = null;
    try {
        console.log(`IA: generando ${tipo} sobre ${tema}`);
        await sock.sendMessage(jid, { text: `Generando ${config.label}...\nEsto puede tardar unos segundos...` });

        const documento = await generarDocumentoAcademico(tipo, tema);
        const texto = documentoATexto(documento);
        await enviarTextoLargo(sock, jid, texto);

        await sock.sendMessage(jid, { text: `Creando documento ${formato === "pptx" ? "PowerPoint" : "Word"}...` });
        if (formato === "pptx") {
            archivo = await crearDocumentoPptx(documento, TMP);
        } else {
            archivo = await crearDocumentoWord(documento, TMP);
        }

        await sock.sendMessage(jid, {
            document: fs.readFileSync(archivo.filePath),
            mimetype: archivo.mimetype,
            fileName: archivo.fileName,
        });
        console.log(`IA: documento enviado ${archivo.fileName}`);
    } catch (err) {
        console.error(`Error !${tipo}:`, obtenerDetalleErrorIa(err));
        await sock.sendMessage(jid, { text: crearMensajeErrorIa(err) });
    } finally {
        if (archivo?.filePath) {
            try { if (fs.existsSync(archivo.filePath)) fs.unlinkSync(archivo.filePath); } catch {}
        }
    }
}

async function enviarTextoLargo(sock, jid, texto, maxLength = 3500) {
    const partes = dividirTextoWhatsApp(texto, maxLength);
    for (const parte of partes) {
        await sock.sendMessage(jid, { text: parte });
    }
}

function dividirTextoWhatsApp(texto, maxLength = 3500) {
    const limpio = String(texto || "").trim();
    if (!limpio) return ["Sin contenido generado."];

    const partes = [];
    let actual = "";
    for (const bloque of limpio.split(/\n{2,}/)) {
        const candidato = actual ? `${actual}\n\n${bloque}` : bloque;
        if (candidato.length <= maxLength) {
            actual = candidato;
            continue;
        }

        if (actual) partes.push(actual);
        if (bloque.length <= maxLength) {
            actual = bloque;
            continue;
        }

        for (let i = 0; i < bloque.length; i += maxLength) {
            partes.push(bloque.slice(i, i + maxLength));
        }
        actual = "";
    }
    if (actual) partes.push(actual);
    return partes;
}

function crearMensajeErrorIa(err) {
    if (err.message === "OPENAI_API_KEY_MISSING") return "La IA aun no esta configurada. Define *OPENAI_API_KEY* en el archivo .env.";
    if (err.message === "GEMINI_API_KEY_MISSING") return "La IA aun no esta configurada. Define *GEMINI_API_KEY* en el archivo .env.";
    if (err.message === "IA_EMPTY_INPUT") return "Escribe un tema o pregunta despues del comando.";
    if (err.message === "OPENAI_INVALID_JSON") return "La IA genero una respuesta con formato invalido. Intenta de nuevo con un tema mas especifico.";
    if (err.message === "GEMINI_EMPTY_RESPONSE") return "Gemini no devolvio texto. Intenta otra vez con un tema mas especifico.";
    if (err.code === "ECONNABORTED") return "La IA tardo demasiado en responder. Intenta otra vez en unos minutos.";

    const status = err.response?.status;
    if (status === 400) return "La API de IA rechazo la solicitud. Revisa el modelo configurado.";
    if (status === 401 || status === 403) return "La API de IA rechazo la key. Revisa la clave en el .env.";
    if (status === 429) return "La API de IA limito las solicitudes o no hay cuota disponible.";
    if (status >= 500) return "La API de IA esta fallando temporalmente. Intenta mas tarde.";

    return "No pude generar la respuesta con IA ahora. Revisa la configuracion o intenta mas tarde.";
}

function obtenerDetalleErrorIa(err) {
    return err.response?.data?.error?.message || err.response?.data?.message || err.message;
}

function crearMensajePing(msg) {
    const timestamp = Number(msg.messageTimestamp || 0) * 1000;
    const latencia = timestamp > 0 ? Math.max(0, Date.now() - timestamp) : null;
    return latencia === null
        ? "🏓 Pong! Bot activo."
        : `🏓 Pong!\n⚡ Latencia: ${latencia} ms`;
}

function crearMensajeEstado() {
    const memoria = process.memoryUsage();
    const uptime = formatearDuracion(process.uptime());
    const rssMB = memoria.rss / (1024 * 1024);
    const heapMB = memoria.heapUsed / (1024 * 1024);

    return [
        "*Estado del bot*",
        "",
        `🤖 Bot: ${BOT_NAME}`,
        `⏱️ Encendido: ${uptime}`,
        `💾 Memoria: ${rssMB.toFixed(1)}MB RSS / ${heapMB.toFixed(1)}MB heap`,
        `🖥️ Sistema: ${process.platform}`,
        `📁 DATA_DIR: ${DATA_DIR}`,
        `▶️ yt-dlp: ${ytdlpDisponible() ? "OK" : "No encontrado"}`,
        `🎬 ffmpeg: ${ffmpegDisponible() ? "OK" : "No encontrado"}`,
        `🎵 TikTok monitor: ${tiktokMonitorTimer ? "activo" : "apagado"}`,
    ].join("\n");
}

function formatearDuracion(segundosTotales) {
    const total = Math.floor(segundosTotales);
    const dias = Math.floor(total / 86400);
    const horas = Math.floor((total % 86400) / 3600);
    const minutos = Math.floor((total % 3600) / 60);
    const segundos = total % 60;
    const partes = [];
    if (dias) partes.push(`${dias}d`);
    if (horas) partes.push(`${horas}h`);
    if (minutos) partes.push(`${minutos}m`);
    partes.push(`${segundos}s`);
    return partes.join(" ");
}

function ffmpegDisponible() {
    return !tieneRutaLocalOBsoluta(FFMPEG) || fs.existsSync(FFMPEG);
}

async function consultarDniComando(sock, jid, dni) {
    if (!/^\d{8}$/.test(dni)) {
        await sock.sendMessage(jid, { text: "Uso: *!dni 12345678*\nDebe tener 8 digitos." });
        return;
    }

    const dniApiUrl = obtenerDniApiUrl();
    if (!dniApiUrl || !process.env.DNI_API_TOKEN) {
        await sock.sendMessage(jid, {
            text: "La consulta DNI aun no esta configurada.\n\nDefine *DNI_API_TOKEN* en el .env con tu API key de VerificaPE."
        });
        return;
    }

    try {
        const data = await consultarDniApi(dni, dniApiUrl);
        await sock.sendMessage(jid, { text: formatearRespuestaDni(dni, data) });
    } catch (err) {
        const estado = err.response?.status;
        const detalle = err.response?.data?.message || err.response?.data?.error || err.message;
        console.error("Error !dni:", estado || "", detalle);
        await sock.sendMessage(jid, { text: crearMensajeErrorDni(estado) });
    }
}

function obtenerDniApiUrl() {
    return (process.env.DNI_API_URL || DEFAULT_DNI_API_URL).trim();
}

async function consultarDniApi(dni, dniApiUrl = obtenerDniApiUrl()) {
    const apiUrl = dniApiUrl.includes("{dni}")
        ? dniApiUrl.replaceAll("{dni}", encodeURIComponent(dni))
        : `${dniApiUrl.replace(/\/$/, "")}/${encodeURIComponent(dni)}`;

    const headers = {
        "Accept": "application/json",
        "User-Agent": "JABESHT-BOT/1.0"
    };
    if (process.env.DNI_API_TOKEN) headers.Authorization = `Bearer ${process.env.DNI_API_TOKEN}`;

    const { data } = await axios.get(apiUrl, { timeout: 12_000, headers });
    return data;
}

function crearMensajeErrorDni(estado) {
    if (estado === 401 || estado === 403) return "No pude consultar DNI: la API key fue rechazada. Revisa *DNI_API_TOKEN*.";
    if (estado === 404) return "No pude consultar DNI: la ruta de la API no existe. Revisa *DNI_API_URL*.";
    if (estado === 429) return "No pude consultar DNI: se agotaron o limitaron las consultas de la API.";
    return "No pude consultar ese DNI ahora. Puede que el DNI puesto no exista.";
}

function formatearRespuestaDni(dni, data) {
    const payload = data?.data || data?.result || data?.persona || data;
    const nombres = extraerCampo(payload, ["nombres", "nombre", "names", "prenombres"]);
    const apellidoPaterno = extraerCampo(payload, ["apellidoPaterno", "apellido_paterno", "paternalSurname", "apepat", "paterno"]);
    const apellidoMaterno = extraerCampo(payload, ["apellidoMaterno", "apellido_materno", "maternalSurname", "apemat", "materno"]);
    const nombreCompleto = extraerCampo(payload, ["nombreCompleto", "nombre_completo", "fullName", "fullname"]);
    const fechaNacimiento = extraerCampo(payload, ["fechaNacimiento", "fecha_nacimiento", "birthDate"]);
    const genero = extraerCampo(payload, ["genero", "sexo", "gender"]);
    const fuente = extraerCampo(payload, ["fuente", "source"]);

    const lineas = [
        "*Consulta DNI*",
        "",
        `🪪 DNI: ${dni}`,
    ];

    if (nombreCompleto) lineas.push(`👤 Nombre Completo: ${nombreCompleto}`);
    
    if (nombres) lineas.push(`👤 Nombre: ${nombres}`);

    if (apellidoPaterno) lineas.push(`📌 Apellido paterno: ${apellidoPaterno}`);

    if (apellidoMaterno) lineas.push(`📌 Apellido materno: ${apellidoMaterno}`);

    if (fechaNacimiento) lineas.push(`Nacimiento: ${fechaNacimiento}`);

    if (genero) lineas.push(`Genero: ${genero}`);

    if (fuente) lineas.push(`JABESHT BOT: ${fuente}`);

    if (lineas.length === 3) lineas.push("La API respondio, pero no encontre campos de nombre reconocibles.");
    return lineas.join("\n");
}

function extraerCampo(obj, nombres) {
    if (!obj || typeof obj !== "object") return null;
    for (const nombre of nombres) {
        const valor = obj[nombre];
        if (valor !== undefined && valor !== null && String(valor).trim()) return String(valor).trim();
    }
    return null;
}

async function crearStickerComando(sock, jid, msg) {
    if (!ffmpegDisponible()) {
        await sock.sendMessage(jid, { text: "No encontre ffmpeg. Configura *FFMPEG_PATH* para crear stickers." });
        return;
    }

    const mediaMsg = obtenerMensajeMedia(msg);
    if (!mediaMsg) {
        await sock.sendMessage(jid, { text: "Responde a una imagen/video con *!s* o envia una imagen/video con caption *!s*." });
        return;
    }

    const tipo = mediaMsg.message?.imageMessage ? "image" : "video";
    const mimetype = mediaMsg.message?.imageMessage?.mimetype || mediaMsg.message?.videoMessage?.mimetype || "";
    const extension = mimetype.includes("png") ? ".png" : mimetype.includes("webp") ? ".webp" : tipo === "video" ? ".mp4" : ".jpg";
    const base = path.join(TMP, `sticker_${Date.now()}`);
    const entrada = `${base}${extension}`;
    const salida = `${base}.webp`;

    try {
        const buffer = await downloadMediaMessage(
            mediaMsg,
            "buffer",
            {},
            {
                logger: pino({ level: "silent" }),
                reuploadRequest: sock.updateMediaMessage,
            }
        );

        fs.writeFileSync(entrada, buffer);
        await convertirASticker(entrada, salida, tipo);

        await sock.sendMessage(jid, {
            sticker: fs.readFileSync(salida),
        });
    } catch (err) {
        console.error("Error !s:", err.message);
        await sock.sendMessage(jid, { text: "No pude crear el sticker. Prueba con otra imagen o un video corto." });
    } finally {
        try { if (fs.existsSync(entrada)) fs.unlinkSync(entrada); } catch {}
        try { if (fs.existsSync(salida)) fs.unlinkSync(salida); } catch {}
    }
}

function obtenerMensajeMedia(msg) {
    const directo = normalizarMensajeMedia(msg.message);
    if (directo) return { key: msg.key, message: directo };

    const contextInfo = msg.message?.extendedTextMessage?.contextInfo ||
        msg.message?.imageMessage?.contextInfo ||
        msg.message?.videoMessage?.contextInfo;
    const quoted = normalizarMensajeMedia(contextInfo?.quotedMessage);
    if (!quoted) return null;

    return {
        key: {
            remoteJid: msg.key.remoteJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant,
        },
        message: quoted,
    };
}

function normalizarMensajeMedia(message) {
    if (!message) return null;
    const contenido = message.ephemeralMessage?.message ||
        message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message ||
        message.documentWithCaptionMessage?.message ||
        message;

    if (contenido.imageMessage || contenido.videoMessage) return contenido;
    return null;
}

function convertirASticker(entrada, salida, tipo) {
    const filtroImagen = "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000";
    const filtroVideo = `fps=15,${filtroImagen}`;
    const args = tipo === "video"
        ? ["-y", "-i", entrada, "-t", "6", "-vf", filtroVideo, "-vcodec", "libwebp", "-lossless", "0", "-q:v", "65", "-preset", "default", "-loop", "0", "-an", "-vsync", "0", salida]
        : ["-y", "-i", entrada, "-vf", filtroImagen, "-vcodec", "libwebp", "-lossless", "0", "-q:v", "80", "-preset", "default", "-loop", "0", "-an", "-vsync", "0", salida];

    return runProceso(FFMPEG, args, 60_000);
}

function runProceso(comando, args, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(comando, args, {
            windowsHide: true,
            shell: false,
        });
        let stderr = "";
        proc.stderr.on("data", d => { stderr += d.toString(); });
        const timer = setTimeout(() => {
            proc.kill();
            reject(new Error("Timeout proceso"));
        }, timeoutMs);
        proc.on("close", code => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(stderr.slice(-1000) || `Proceso salio con codigo ${code}`));
        });
        proc.on("error", err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

const TIKTOK_API_URL = (process.env.TIKTOK_API_URL || "https://www.tikwm.com/api/").trim();

function esUrlTiktok(url) {
    return url.includes("tiktok.com") || url.includes("vm.tiktok.com") || url.includes("vt.tiktok.com");
}

function esUrlFotoTiktok(url) {
    return /\/photo\//i.test(url);
}

function esErrorFotoTiktok(errorMsg, url) {
    const msg = String(errorMsg || "").toLowerCase();
    if (esUrlFotoTiktok(url)) return true;
    if (msg.includes("no video formats found")) return true;
    if (msg.includes("unsupported url") && msg.includes("tiktok.com/?")) return false;
    if (msg.includes("unsupported url") && msg.includes("/photo/")) return true;
    return msg.includes("photo");
}

function infoDesdeTiktokApi(data, url) {
    const imagenes = Array.isArray(data.images) ? data.images.filter(Boolean) : [];
    const esFoto = imagenes.length > 0 || (!data.duration && !!data.cover);
    return {
        url,
        title: data.title || "TikTok",
        duracion: Number(data.duration) || 0,
        thumbnail: data.cover || imagenes[0] || null,
        esFoto,
        esCarrusel: imagenes.length > 1,
        isTiktok: true,
        imagenes,
    };
}

async function consultarTiktokApi(url) {
    const { data } = await axios.post(TIKTOK_API_URL, { url }, {
        timeout: 30_000,
        headers: {
            "Content-Type": "application/json",
            "User-Agent": "JABESHT-BOT/1.0",
        },
    });
    if (data.code !== 0 || !data.data) {
        throw new Error(data.msg || "No se pudo consultar TikTok");
    }
    return data.data;
}

async function obtenerInfoTiktokFoto(url) {
    const data = await consultarTiktokApi(url);
    const info = infoDesdeTiktokApi(data, url);
    if (!info.esFoto) throw new Error("No se encontraron imágenes en ese TikTok");
    return info;
}

async function obtenerInfoVideo(url) {
    const isTiktok = esUrlTiktok(url);

    if (isTiktok && esUrlFotoTiktok(url)) {
        return obtenerInfoTiktokFoto(url);
    }
    
    // TikTok: intenta sin argumentos de formato primero
    let args = ["--dump-json", "--no-playlist"];
    if (!isTiktok) {
        args.push("--no-warnings");
    }
    args.push(url);
    
    try {
        const stdout = await runYtdlp(args, 30_000);
        const info = JSON.parse(stdout.trim().split("\n")[0]);
        
        // Detectar si es carrusel de imágenes (TikTok)
        const esCarrusel = info._type === "playlist" || (info.entries && info.entries.length > 1 && !info.ext);
        
        return {
            url:       info.webpage_url || info.original_url || url,
            title:     info.title || info.fulltitle || "Post",
            duracion:  Number(info.duration) || 0,
            thumbnail: info.thumbnail || null,
            esCarrusel,
            isTiktok,
            rawInfo: info,
        };
    } catch (err) {
        if (isTiktok && esErrorFotoTiktok(err.message, url)) {
            return obtenerInfoTiktokFoto(url);
        }
        throw err;
    }
}

function extraerUrlComando(texto) {
    return String(texto || "").trim().split(/\s+/).slice(1).join(" ").trim();
}

function esUrlDescargable(url) {
    try {
        const parsed = new URL(url);
        if (!["http:", "https:"].includes(parsed.protocol)) return false;
        const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
        return (
            host === "youtu.be" ||
            host.endsWith("youtube.com") ||
            host.endsWith("tiktok.com") ||
            host.endsWith("vm.tiktok.com") ||
            host.endsWith("vt.tiktok.com") ||
            host.endsWith("facebook.com") ||
            host.endsWith("fb.watch")
        );
    } catch {
        return false;
    }
}

// ─── Buscar el mejor resultado ────────────────────────────────────────────────
async function buscarMejor(sock, jid, query, cleanSender) {
    try {
        await sock.sendMessage(jid, { text: `🔍 Buscando: *${query}*...` });
        const { videos } = await ytSearch(query);
        const validos = (videos || []).filter(v => v.seconds > 0 && v.seconds <= 600);

        if (!validos.length) {
            await sock.sendMessage(jid, { text: "❌ No encontré resultados menores de 10 min." });
            return;
        }

        const v = validos[0];
        await preguntarFormato(sock, jid, {
            url:       v.url,
            title:     v.title,
            duracion:  v.seconds,
            thumbnail: v.thumbnail || null,
        }, cleanSender);
    } catch (err) {
        console.error("Error buscarMejor:", err.message);
        await sock.sendMessage(jid, { text: "❌ Error al buscar. Intenta de nuevo." });
    }
}

// ─── Mostrar lista de 8 resultados ───────────────────────────────────────────
async function mostrarLista(sock, jid, query, cleanSender) {
    try {
        await sock.sendMessage(jid, { text: `🔍 Buscando opciones para: *${query}*...` });
        const { videos } = await ytSearch(query);
        const validos = (videos || []).filter(v => v.seconds > 0 && v.seconds <= 600).slice(0, 8);

        if (!validos.length) {
            await sock.sendMessage(jid, { text: "❌ No encontré resultados menores de 10 min." });
            return;
        }

        for (let i = 0; i < validos.length; i++) {
            const v = validos[i];
            const caption = `*${i + 1}.* ${v.title}\n👤 ${v.author.name}  ⏱ ${v.timestamp}`;
            try {
                const thumbBuffer = await descargarImagen(v.thumbnail);
                await sock.sendMessage(jid, { image: thumbBuffer, caption });
            } catch {
                await sock.sendMessage(jid, { text: caption });
            }
            await esperar(400);
        }

        await sock.sendMessage(jid, {
            text: `↩️ Responde con el *número* (1-${validos.length}) para elegir.\n_(Expira en 30 segundos)_`
        });

        const key = `${jid}_${cleanSender}`;
        sesiones.set(key, { tipo: "lista", datos: validos });
        setTimeout(() => { if (sesiones.has(key)) sesiones.delete(key); }, 30_000);

    } catch (err) {
        console.error("Error mostrarLista:", err.message);
        await sock.sendMessage(jid, { text: "❌ Error al buscar. Intenta de nuevo." });
    }
}

// ─── Mostrar miniatura y preguntar formato ────────────────────────────────────
async function preguntarFormato(sock, jid, { url, title, duracion, thumbnail }, cleanSender) {
    const min = Math.floor(duracion / 60);
    const seg = String(duracion % 60).padStart(2, "0");
    const caption = `🎵 *${title}*\n⏱ ${min}:${seg}\n\n¿En qué formato?\n*1* — 🎵 MP3 (solo audio)\n*2* — 🎬 MP4 (video)`;

    try {
        const thumbBuffer = thumbnail ? await descargarImagen(thumbnail) : null;
        if (thumbBuffer) {
            await sock.sendMessage(jid, { image: thumbBuffer, caption });
        } else {
            await sock.sendMessage(jid, { text: caption });
        }
    } catch {
        await sock.sendMessage(jid, { text: caption });
    }

    const key = `${jid}_${cleanSender}`;
    sesiones.set(key, { tipo: "formato", datos: { url, title, duracion, thumbnail } });
    setTimeout(() => { if (sesiones.has(key)) sesiones.delete(key); }, 30_000);
}

// ─── Descargar y enviar MP3 con yt-dlp ───────────────────────────────────────
async function descargarAudio(sock, jid, url, title, duracion) {
    const base    = path.join(TMP, `audio_${Date.now()}`);
    const archivo = `${base}.mp3`;
    try {
        const args = [
            "-x", "--audio-format", "mp3", "--audio-quality", "0",
            "--no-playlist",
            "-o", `${base}.%(ext)s`,
            url
        ];
        console.log("▶ yt-dlp audio:", args.join(" "));
        await runYtdlp(args, 120_000);

        if (!fs.existsSync(archivo)) {
            // A veces yt-dlp genera .m4a si no tiene ffmpeg; buscar alternativa
            const posibles = fs.readdirSync(TMP).filter(f => f.startsWith(path.basename(base)));
            if (!posibles.length) throw new Error("Archivo de audio no generado");
            const audioFile = path.join(TMP, posibles[0]);
            await sock.sendMessage(jid, {
                audio: fs.readFileSync(audioFile),
                mimetype: "audio/mp4",
                ptt: false,
                fileName: `${title}.m4a`,
            });
            fs.unlinkSync(audioFile);
        } else {
            await sock.sendMessage(jid, {
                audio: fs.readFileSync(archivo),
                mimetype: "audio/mpeg",
                ptt: false,
                fileName: `${title}.mp3`,
            });
            fs.unlinkSync(archivo);
        }

        const min = Math.floor(duracion / 60);
        const seg = String(duracion % 60).padStart(2, "0");
        await sock.sendMessage(jid, { text: `✅ *${title}*\n⏱ ${min}:${seg}` });

    } catch (err) {
        console.error("Error descargarAudio:", err.message);
        // Limpiar archivos huérfanos
        fs.readdirSync(TMP)
            .filter(f => f.startsWith(path.basename(base)))
            .forEach(f => { try { fs.unlinkSync(path.join(TMP, f)); } catch {} });
        await sock.sendMessage(jid, { text: "❌ No pude descargar el audio. Intenta con otro video.\n\n💡 Si el error persiste, asegúrate de tener *ffmpeg* instalado." });
    }
}

// ─── Descargar fotos/carruseles de TikTok ─────────────────────────────────────
async function descargarImagenesTiktok(sock, jid, url, title, imagenesPrecargadas = null) {
    try {
        await sock.sendMessage(jid, { text: "⏳ Descargando imagen(es) de TikTok..." });

        let imagenes = imagenesPrecargadas;
        let titulo = title || "TikTok";

        if (!imagenes?.length) {
            const data = await consultarTiktokApi(url);
            titulo = data.title || titulo;
            imagenes = Array.isArray(data.images) ? data.images.filter(Boolean) : [];
            if (!imagenes.length && data.cover) imagenes = [data.cover];
        }

        if (!imagenes.length) {
            throw new Error("No se encontraron imágenes");
        }

        const imagenesProcesar = imagenes.slice(0, 10);
        await sock.sendMessage(jid, { text: `📷 Encontré ${imagenes.length} imagen(es). Enviando...` });

        for (let i = 0; i < imagenesProcesar.length; i++) {
            try {
                const buffer = await descargarImagen(imagenesProcesar[i]);
                await sock.sendMessage(jid, {
                    image: buffer,
                    caption: imagenes.length > 1 ? `Imagen ${i + 1}/${imagenes.length}` : titulo,
                });
                await esperar(300);
            } catch (e) {
                console.error(`Error enviando imagen ${i + 1}:`, e.message);
            }
        }

        if (imagenes.length > 10) {
            await sock.sendMessage(jid, { text: `ℹ️ Hay ${imagenes.length - 10} imagen(es) más, pero solo envié las primeras 10.` });
        }

        await sock.sendMessage(jid, { text: `✅ *${titulo}*` });
    } catch (err) {
        console.error("Error descargarImagenesTiktok:", err.message);
        throw err;
    }
}

async function descargarCarruselImagenes(sock, jid, url, title) {
    try {
        await descargarImagenesTiktok(sock, jid, url, title);
    } catch (err) {
        await sock.sendMessage(jid, { text: "❌ No pude descargar el carrusel. Puede ser privado o restringido." });
    }
}

// ─── Descargar y enviar MP4 con yt-dlp ───────────────────────────────────────
async function descargarVideo(sock, jid, url, title) {
    const base    = path.join(TMP, `video_${Date.now()}`);
    const archivo = `${base}.mp4`;
    try {
        const args = [
            "-f", "bv*[height<=720]+ba/b[height<=720]/best[height<=720]/best",
            "--merge-output-format", "mp4",
            "--remux-video", "mp4",
            "--no-playlist",
            "-o", `${base}.%(ext)s`,
            url
        ];
        console.log("▶ yt-dlp video:", args.join(" "));
        await runYtdlp(args, 180_000);

        const videoFile = buscarArchivoGenerado(base, ".mp4") || buscarArchivoGenerado(base);
        if (!videoFile) throw new Error("Archivo de video no generado");

        const sizeMB = fs.statSync(videoFile).size / (1024 * 1024);
        if (sizeMB > 60) {
            await sock.sendMessage(jid, { 
                text: `⚠️ El video pesa ${sizeMB.toFixed(1)}MB (límite WhatsApp 64MB). Te envío el MP3.` 
            });
            limpiarArchivosGenerados(base);
            // Obtener duración real del archivo y enviar audio
            await descargarAudio(sock, jid, url, title, 0);
            return;
        }

        await sock.sendMessage(jid, {
            video: fs.readFileSync(videoFile),
            mimetype: "video/mp4",
            fileName: `${title}.mp4`,
        });
        await sock.sendMessage(jid, { text: `✅ *${title}*\n📦 ${sizeMB.toFixed(1)}MB` });
        limpiarArchivosGenerados(base);

    } catch (err) {
        console.error("Error descargarVideo:", err.message);
        limpiarArchivosGenerados(base);
        // Si falla el video, intentar como carrusel (por si es TikTok)
        try {
            await descargarCarruselImagenes(sock, jid, url, title);
        } catch (e) {
            await sock.sendMessage(jid, { text: "❌ No pude descargar el video ni como carrusel. Prueba con MP3." });
        }
    }
}

function buscarArchivoGenerado(base, extensionPreferida = null) {
    const prefijo = path.basename(base);
    const archivos = fs.readdirSync(TMP)
        .filter(f => f.startsWith(prefijo))
        .map(f => path.join(TMP, f))
        .filter(f => fs.existsSync(f) && fs.statSync(f).isFile());

    if (extensionPreferida) {
        const preferido = archivos.find(f => path.extname(f).toLowerCase() === extensionPreferida);
        if (preferido) return preferido;
    }

    return archivos[0] || null;
}

function limpiarArchivosGenerados(base) {
    const prefijo = path.basename(base);
    try {
        fs.readdirSync(TMP)
            .filter(f => f.startsWith(prefijo))
            .forEach(f => {
                try { fs.unlinkSync(path.join(TMP, f)); } catch {}
            });
    } catch {}
}

// ─── Utilidades ───────────────────────────────────────────────────────────────
// ─── Monitor TikTok ─────────────────────────────────────────────────────────
function iniciarMonitorTiktok(sock) {
    if (tiktokMonitorTimer) return;

    if (!botConfig.tiktokGroupJid || !botConfig.tiktokUsername) {
        console.log("TikTok: usa !activartiktok @usuario en un grupo para activar avisos.");
        return;
    }

    console.log(`TikTok: monitoreando @${botConfig.tiktokUsername} para ${botConfig.tiktokGroupJid}`);
    revisarTiktokYNotificar(sock).catch(err => console.error("TikTok monitor:", err.message));
    tiktokMonitorTimer = setInterval(() => {
        revisarTiktokYNotificar(sock).catch(err => console.error("TikTok monitor:", err.message));
    }, TIKTOK_CHECK_MS);
}

function detenerMonitorTiktok() {
    if (!tiktokMonitorTimer) return;
    clearInterval(tiktokMonitorTimer);
    tiktokMonitorTimer = null;
}

async function inicializarEstadoTiktok(username) {
    try {
        const video = await obtenerUltimoVideoTiktok(username);
        const estado = cargarEstadoTiktok();
        estado.usuarios = estado.usuarios || {};
        estado.usuarios[username] = {
            lastVideoId: video.id,
            lastUrl: video.url,
            updatedAt: new Date().toISOString()
        };
        guardarEstadoTiktok(estado);
    } catch (err) {
        console.error("TikTok init:", err.message);
    }
}

async function revisarTiktokYNotificar(sock) {
    if (!botConfig.tiktokGroupJid || !botConfig.tiktokUsername) return;

    const username = botConfig.tiktokUsername;
    const video = await obtenerUltimoVideoTiktok(username);
    const estado = cargarEstadoTiktok();
    estado.usuarios = estado.usuarios || {};

    const anterior = estado.usuarios[username]?.lastVideoId;
    if (!anterior) {
        estado.usuarios[username] = {
            lastVideoId: video.id,
            lastUrl: video.url,
            updatedAt: new Date().toISOString()
        };
        guardarEstadoTiktok(estado);
        return;
    }

    if (video.id === anterior) return;

    await sock.sendMessage(botConfig.tiktokGroupJid, { text: crearMensajeTiktok(video) });
    estado.usuarios[username] = {
        lastVideoId: video.id,
        lastUrl: video.url,
        updatedAt: new Date().toISOString()
    };
    guardarEstadoTiktok(estado);
}

async function obtenerUltimoVideoTiktok(username) {
    if (!ytdlpDisponible()) {
        throw new Error("yt-dlp no esta disponible");
    }

    const cleanUser = limpiarUsuarioTiktok(username);
    const perfilUrl = `https://www.tiktok.com/@${cleanUser}`;
    const stdout = await runYtdlp([
        "--dump-json",
        "--playlist-end", "1",
        "--no-warnings",
        perfilUrl
    ], 120_000);

    const videos = stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            try { return JSON.parse(line); } catch { return null; }
        })
        .filter(Boolean)
        .flatMap(item => Array.isArray(item.entries) ? item.entries : [item])
        .filter(item => item && item.id);

    if (!videos.length) throw new Error(`No se encontro ultimo video de @${cleanUser}`);

    const video = videos[0];
    const id = String(video.id);
    const descripcion = video.description || video.title || "Sin descripcion";

    return {
        id,
        username: limpiarUsuarioTiktok(video.uploader_id || video.uploader || video.channel || cleanUser),
        description: descripcion,
        url: video.webpage_url || `https://www.tiktok.com/@${cleanUser}/video/${id}`,
        detectedAt: formatearFechaDeteccion()
    };
}

function crearMensajeTiktok(video) {
    return [
        "📢 *NUEVO VIDEO EN TIKTOK*",
        "",
        `👤 *Usuario:* @${video.username}`,
        `📝 *Descripcion:* ${video.description}`,
        `🔗 *URL:* ${video.url}`,
        `🕒 *Detectado:* ${video.detectedAt}`,
        "",
        "⚡ Detectado automaticamente por el bot"
    ].join("\n");
}

function limpiarUsuarioTiktok(usuario) {
    return String(usuario || "")
        .trim()
        .replace(/^https?:\/\/(www\.)?tiktok\.com\//i, "")
        .replace(/^@/, "")
        .replace(/^\/?@?/, "")
        .split(/[/?#\s]/)[0]
        .replace(/[^a-zA-Z0-9._-]/g, "");
}

function formatearFechaDeteccion() {
    return new Date().toLocaleString("es-PE", {
        timeZone: "America/Lima",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    });
}

function descargarImagen(url) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const req = https.get(url, {
            headers: {
                "User-Agent": "Mozilla/5.0",
                "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
            }
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                const nextUrl = new URL(res.headers.location, url).toString();
                descargarImagen(nextUrl).then(resolve).catch(reject);
                return;
            }
            if (res.statusCode !== 200) { reject(new Error("HTTP " + res.statusCode)); return; }
            res.on("data", c => chunks.push(c));
            res.on("end", () => resolve(Buffer.concat(chunks)));
        });
        req.on("error", reject);
        req.setTimeout(8000, () => { req.destroy(); reject(new Error("Timeout")); });
    });
}

function esperar(ms) { return new Promise(r => setTimeout(r, ms)); }

configurarApagadoLimpio();
iniciarHealthServer();
startBot().catch(err => {
    console.error("Error fatal iniciando bot:", err);
    process.exit(1);
});