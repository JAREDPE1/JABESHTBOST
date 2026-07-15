const axios = require("axios");
const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..");
const CONFIG_FILE = path.join(DATA_DIR, "monitors-config.json");
const IG_STATE_FILE = path.join(DATA_DIR, "instagram-state.json");

let instagramInterval = null;

function decodeXmlEntities(str) {
    if (!str) return "";
    return str
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

// ─── Interfaces y Proveedores ──────────────────────────────────────────────────

class InstagramProvider {
    async getLatestPosts(username) {
        throw new Error("Method getLatestPosts() not implemented");
    }
}

class RSSHubInstagramProvider extends InstagramProvider {
    constructor(host = null) {
        super();
        this.host = host || process.env.INSTAGRAM_RSSHUB_HOST || "https://rsshub.app";
        // Clean host URL
        this.host = this.host.replace(/\/$/, "");
    }

    async getLatestPosts(username) {
        const url = `${this.host}/instagram/user/${username}`;
        console.log(`RSSHub Instagram: consultando ${url}...`);
        
        const { data: xml } = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/xml,text/xml,*/*'
            },
            timeout: 15000
        });

        const items = [];
        const itemRegex = /<item>([\s\S]*?)<\/item>/g;
        let match;
        
        while ((match = itemRegex.exec(xml)) !== null) {
            const itemHtml = match[1];
            const linkMatch = itemHtml.match(/<link>([^<]+)<\/link>/i);
            const titleMatch = itemHtml.match(/<title>([^<]+)<\/title>/i);
            const descMatch = itemHtml.match(/<description>([\s\S]*?)<\/description>/i);
            
            if (linkMatch) {
                const url = linkMatch[1].trim();
                const title = titleMatch ? titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
                const description = descMatch ? descMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
                
                const imgMatch = description.match(/<img[^>]+src="([^"]+)"/i);
                const mediaUrl = imgMatch ? imgMatch[1] : null;
                const isVideo = description.includes('<video') || description.includes('video');
                
                const shortcodeMatch = url.match(/\/p\/([a-zA-Z0-9_-]+)/) || url.match(/\/reel\/([a-zA-Z0-9_-]+)/);
                const id = shortcodeMatch ? shortcodeMatch[1] : url.split('/').filter(Boolean).pop();

                items.push({
                    id,
                    url,
                    caption: decodeXmlEntities(title || description.replace(/<[^>]+>/g, '').trim()),
                    mediaUrl,
                    isVideo
                });
            }
        }
        return items.reverse();
    }
}

class RapidApiInstagramProvider extends InstagramProvider {
    constructor(apiKey, host = null) {
        super();
        this.apiKey = apiKey;
        this.host = host || process.env.INSTAGRAM_RAPIDAPI_HOST || "instagram-scraper-api2.p.rapidapi.com";
    }

    async getLatestPosts(username) {
        const url = `https://${this.host}/v1/posts?username_or_id_or_url=${username}`;
        console.log(`RapidAPI Instagram: consultando ${url}...`);

        const { data } = await axios.get(url, {
            headers: {
                'X-RapidAPI-Key': this.apiKey,
                'X-RapidAPI-Host': this.host
            },
            timeout: 15000
        });

        const posts = data.data?.items || data.items || data.data || [];
        return posts.map(item => {
            const shortcode = item.code || item.shortcode || item.id;
            const captionText = item.caption?.text || item.caption || "";
            const isVideo = Boolean(item.media_type === 2 || item.is_video || item.video_url);
            const mediaUrl = item.video_url || item.image_versions2?.candidates?.[0]?.url || item.thumbnail_url || item.display_url;
            return {
                id: shortcode,
                url: `https://www.instagram.com/p/${shortcode}/`,
                caption: captionText,
                mediaUrl,
                isVideo
            };
        }).reverse();
    }
}

class DummyInstagramProvider extends InstagramProvider {
    async getLatestPosts(username) {
        console.warn(`DummyInstagramProvider: No hay proveedor configurado correctamente para @${username}.`);
        return [];
    }
}

// ─── Selector de Proveedor ──────────────────────────────────────────────────────

function obtenerProveedor() {
    const providerType = (process.env.INSTAGRAM_PROVIDER || "rsshub").toLowerCase().trim();
    
    if (providerType === "rapidapi" && process.env.INSTAGRAM_RAPIDAPI_KEY) {
        return new RapidApiInstagramProvider(process.env.INSTAGRAM_RAPIDAPI_KEY);
    }
    
    if (providerType === "rsshub") {
        return new RSSHubInstagramProvider();
    }
    
    return new DummyInstagramProvider();
}

// ─── Funciones Auxiliares de Persistencia ──────────────────────────────────────

function cargarMonitorsConfig() {
    try {
        if (!fs.existsSync(CONFIG_FILE)) {
            return { youtube: { channels: {} }, instagram: { users: {} } };
        }
        const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        if (!data.youtube) data.youtube = { channels: {} };
        if (!data.instagram) data.instagram = { users: {} };
        if (!data.instagram.users) data.instagram.users = {};
        return data;
    } catch (err) {
        console.error("Error leyendo config de monitores:", err.message);
        return { youtube: { channels: {} }, instagram: { users: {} } };
    }
}

function guardarMonitorsConfig(config) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
    } catch (err) {
        console.error("Error guardando config de monitores:", err.message);
    }
}

function cargarInstagramState() {
    try {
        if (!fs.existsSync(IG_STATE_FILE)) return { users: {} };
        const data = JSON.parse(fs.readFileSync(IG_STATE_FILE, "utf8"));
        if (!data.users) data.users = {};
        return data;
    } catch (err) {
        console.error("Error leyendo estado de Instagram:", err.message);
        return { users: {} };
    }
}

function guardarInstagramState(state) {
    try {
        fs.writeFileSync(IG_STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error("Error guardando estado de Instagram:", err.message);
    }
}

function limpiarUsuarioInstagram(username) {
    return String(username || "")
        .trim()
        .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
        .replace(/^@/, "")
        .replace(/^\/?@?/, "")
        .split(/[/?#\s]/)[0]
        .replace(/[^a-zA-Z0-9._-]/g, "");
}

// ─── Monitoreo Periódico ────────────────────────────────────────────────────────

async function revisarInstagramYNotificar(sock) {
    const config = cargarMonitorsConfig();
    const users = config.instagram.users;
    const usernames = Object.keys(users);
    
    if (usernames.length === 0) return;
    
    console.log(`Instagram Monitor: revisando ${usernames.length} cuentas...`);
    const state = cargarInstagramState();
    const provider = obtenerProveedor();
    
    for (const username of usernames) {
        try {
            const userConfig = users[username];
            const chats = userConfig.chats || [];
            if (chats.length === 0) continue;
            
            const posts = await provider.getLatestPosts(username);
            if (posts.length === 0) continue;
            
            if (!state.users[username]) {
                state.users[username] = {
                    lastPostIds: posts.slice(-10).map(p => p.id),
                    updatedAt: new Date().toISOString()
                };
                continue;
            }
            
            const userState = state.users[username];
            if (!userState.lastPostIds) userState.lastPostIds = [];
            
            let stateUpdated = false;
            
            for (const post of posts) {
                if (userState.lastPostIds.includes(post.id)) {
                    continue;
                }
                
                const typeText = post.isVideo ? "🎬 REEL" : "📷 PUBLICACIÓN";
                const messageText = [
                    `📢 *NUEVA ${typeText} EN INSTAGRAM*`,
                    "",
                    `👤 *Usuario:* @${username}`,
                    post.caption ? `📝 *Descripción:* ${post.caption.substring(0, 400)}${post.caption.length > 400 ? "..." : ""}` : "",
                    `🔗 *Enlace:* ${post.url}`,
                ].filter(Boolean).join("\n");
                
                for (const chatJid of chats) {
                    try {
                        if (post.mediaUrl && !post.isVideo) {
                            try {
                                const response = await axios.get(post.mediaUrl, { responseType: 'arraybuffer', timeout: 8000 });
                                const imageBuffer = Buffer.from(response.data);
                                await sock.sendMessage(chatJid, { image: imageBuffer, caption: messageText });
                            } catch {
                                await sock.sendMessage(chatJid, { text: messageText });
                            }
                        } else {
                            await sock.sendMessage(chatJid, { text: messageText });
                        }
                        await new Promise(r => setTimeout(r, 500));
                    } catch (sendErr) {
                        console.error(`Error enviando aviso IG a ${chatJid}:`, sendErr.message);
                    }
                }
                
                userState.lastPostIds.push(post.id);
                stateUpdated = true;
            }
            
            if (userState.lastPostIds.length > 15) {
                userState.lastPostIds = userState.lastPostIds.slice(-15);
            }
            
            if (stateUpdated) {
                userState.updatedAt = new Date().toISOString();
                guardarInstagramState(state);
            }
            
        } catch (err) {
            console.error(`Error monitoreando cuenta de Instagram @${username}:`, err.message);
        }
    }
}

function iniciarMonitorInstagram(sock, intervalMs = 300_000) {
    if (instagramInterval) return;
    console.log("Instagram Monitor: Iniciando servicio...");
    
    revisarInstagramYNotificar(sock).catch(err => console.error("Error en revisión inicial Instagram:", err.message));
    
    instagramInterval = setInterval(() => {
        revisarInstagramYNotificar(sock).catch(err => console.error("Error en revisión Instagram:", err.message));
    }, intervalMs);
}

function detenerMonitorInstagram() {
    if (instagramInterval) {
        clearInterval(instagramInterval);
        instagramInterval = null;
        console.log("Instagram Monitor: Servicio detenido.");
    }
}

// ─── Comandos de Activación y Desactivación ────────────────────────────────────

async function activarCuentaInstagram(sock, chatJid, rawUsername) {
    try {
        const username = limpiarUsuarioInstagram(rawUsername);
        if (!username) {
            await sock.sendMessage(chatJid, { text: "❌ Uso: *!activarig <usuario>*\nEjemplo: *!activarig cristiano*" });
            return;
        }
        
        const config = cargarMonitorsConfig();
        if (!config.instagram.users[username]) {
            config.instagram.users[username] = {
                chats: []
            };
        }
        
        const user = config.instagram.users[username];
        if (!user.chats.includes(chatJid)) {
            user.chats.push(chatJid);
        }
        
        guardarMonitorsConfig(config);
        
        // Initialize state so we don't spam older posts
        const state = cargarInstagramState();
        if (!state.users[username]) {
            try {
                const provider = obtenerProveedor();
                const posts = await provider.getLatestPosts(username);
                state.users[username] = {
                    lastPostIds: posts.slice(-10).map(p => p.id),
                    updatedAt: new Date().toISOString()
                };
                guardarInstagramState(state);
            } catch (err) {
                console.error("No se pudo pre-cargar posts de Instagram:", err.message);
                state.users[username] = {
                    lastPostIds: [],
                    updatedAt: new Date().toISOString()
                };
                guardarInstagramState(state);
            }
        }
        
        iniciarMonitorInstagram(sock);
        
        await sock.sendMessage(chatJid, {
            text: `✅ *Monitoreo de Instagram Activado*\n\n👤 *Usuario:* @${username}\n🔔 Recibirás notificaciones cuando publique fotos, Reels o carruseles.`
        });
        
    } catch (err) {
        console.error("Error activarCuentaInstagram:", err.message);
        await sock.sendMessage(chatJid, {
            text: `❌ *Error al activar:* ${err.message}`
        });
    }
}

async function desactivarCuentaInstagram(sock, chatJid, rawUsername) {
    try {
        const username = limpiarUsuarioInstagram(rawUsername);
        if (!username) {
            await sock.sendMessage(chatJid, { text: "❌ Uso: *!desactivarig <usuario>*\nEjemplo: *!desactivarig cristiano*" });
            return;
        }
        
        const config = cargarMonitorsConfig();
        if (!config.instagram.users[username]) {
            await sock.sendMessage(chatJid, {
                text: `❌ No se encontró ningún monitoreo activo para @${username} en este chat.`
            });
            return;
        }
        
        const user = config.instagram.users[username];
        user.chats = user.chats.filter(c => c !== chatJid);
        
        if (user.chats.length === 0) {
            delete config.instagram.users[username];
            
            const state = cargarInstagramState();
            if (state.users[username]) {
                delete state.users[username];
                guardarInstagramState(state);
            }
        }
        
        guardarMonitorsConfig(config);
        
        await sock.sendMessage(chatJid, {
            text: `❌ *Monitoreo de Instagram Desactivado*\n\n👤 *Usuario:* @${username}\nSe han detenido los avisos para este chat.`
        });
        
    } catch (err) {
        console.error("Error desactivarCuentaInstagram:", err.message);
        await sock.sendMessage(chatJid, {
            text: `❌ *Error al desactivar:* ${err.message}`
        });
    }
}

async function listarCuentasInstagram(sock, chatJid) {
    try {
        const config = cargarMonitorsConfig();
        const monitored = [];
        
        for (const username of Object.keys(config.instagram.users)) {
            const user = config.instagram.users[username];
            if (user.chats.includes(chatJid)) {
                monitored.push(`• *@${username}*`);
            }
        }
        
        if (monitored.length === 0) {
            await sock.sendMessage(chatJid, {
                text: `📷 No hay ninguna cuenta de Instagram activa en este chat.\nUsa: *!activarig <usuario>*`
            });
            return;
        }
        
        await sock.sendMessage(chatJid, {
            text: `📷 *Cuentas de Instagram Monitoreadas en este chat:*\n\n${monitored.join("\n")}`
        });
        
    } catch (err) {
        console.error("Error listarCuentasInstagram:", err.message);
    }
}

module.exports = {
    iniciarMonitorInstagram,
    detenerMonitorInstagram,
    activarCuentaInstagram,
    desactivarCuentaInstagram,
    listarCuentasInstagram,
    RSSHubInstagramProvider,
    RapidApiInstagramProvider
};
