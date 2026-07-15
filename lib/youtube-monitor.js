const axios = require("axios");
const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..");
const CONFIG_FILE = path.join(DATA_DIR, "monitors-config.json");
const YT_STATE_FILE = path.join(DATA_DIR, "youtube-state.json");

let youtubeInterval = null;

function decodeXmlEntities(str) {
    if (!str) return "";
    return str
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

function cargarMonitorsConfig() {
    try {
        if (!fs.existsSync(CONFIG_FILE)) {
            return { youtube: { channels: {} }, instagram: { users: {} } };
        }
        const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        if (!data.youtube) data.youtube = { channels: {} };
        if (!data.youtube.channels) data.youtube.channels = {};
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

function cargarYoutubeState() {
    try {
        if (!fs.existsSync(YT_STATE_FILE)) return { channels: {} };
        const data = JSON.parse(fs.readFileSync(YT_STATE_FILE, "utf8"));
        if (!data.channels) data.channels = {};
        return data;
    } catch (err) {
        console.error("Error leyendo estado de YouTube:", err.message);
        return { channels: {} };
    }
}

function guardarYoutubeState(state) {
    try {
        fs.writeFileSync(YT_STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error("Error guardando estado de YouTube:", err.message);
    }
}

function parseYoutubeInput(input) {
    let clean = input.trim();
    clean = clean.replace(/^(https?:\/\/)?(www\.)?youtube\.com\//i, '');
    
    if (clean.startsWith('@')) {
        return `https://www.youtube.com/${clean}`;
    }
    if (clean.startsWith('channel/')) {
        return `https://www.youtube.com/${clean}`;
    }
    if (clean.startsWith('c/')) {
        return `https://www.youtube.com/${clean}`;
    }
    if (clean.startsWith('user/')) {
        return `https://www.youtube.com/${clean}`;
    }
    if (/^[a-zA-Z0-9_-]+$/.test(clean)) {
        return `https://www.youtube.com/@${clean}`;
    }
    return `https://www.youtube.com/${clean}`;
}

async function resolveChannelInfo(input) {
    let clean = input.trim();
    
    if (/^UC[a-zA-Z0-9_-]{22}$/.test(clean)) {
        const channelId = clean;
        const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
        const { data } = await axios.get(rssUrl, {
            headers: { 
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' 
            }
        });
        const titleMatch = data.match(/<title>([^<]+)<\/title>/i);
        const channelName = titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : 'Canal de YouTube';
        return { channelId, channelName };
    }
    
    const url = parseYoutubeInput(clean);
    const { data } = await axios.get(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
        }
    });
    
    const idMatch = data.match(/<meta itemprop="channelId" content="([^"]+)"/i) || 
                    data.match(/<meta property="og:url" content="https:\/\/www\.youtube\.com\/channel\/([^"]+)"/i);
                    
    const nameMatch = data.match(/<meta property="og:title" content="([^"]+)"/i) ||
                      data.match(/<meta itemprop="name" content="([^"]+)"/i) ||
                      data.match(/<title>([^<]+) - YouTube<\/title>/i);
                      
    if (!idMatch) {
        throw new Error("No se pudo obtener el ID del canal de YouTube. Verifica que la URL sea válida.");
    }
    
    const channelId = idMatch[1];
    const channelName = nameMatch ? decodeXmlEntities(nameMatch[1].trim()) : 'Canal de YouTube';
    
    return { channelId, channelName };
}

function parseYoutubeRss(xml) {
    const entries = [];
    const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
    let match;
    while ((match = entryRegex.exec(xml)) !== null) {
        const entryHtml = match[1];
        const videoIdMatch = entryHtml.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i) || entryHtml.match(/<id>yt:video:([^<]+)<\/id>/i);
        const titleMatch = entryHtml.match(/<title>([^<]+)<\/title>/i);
        const publishedMatch = entryHtml.match(/<published>([^<]+)<\/published>/i);
        
        if (videoIdMatch && titleMatch) {
            const videoId = videoIdMatch[1].trim();
            const title = decodeXmlEntities(titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
            const published = publishedMatch ? publishedMatch[1].trim() : '';
            entries.push({
                id: videoId,
                title: title,
                url: `https://www.youtube.com/watch?v=${videoId}`,
                published: published,
            });
        }
    }
    return entries.reverse();
}

async function isYoutubeShort(videoId) {
    try {
        const url = `https://www.youtube.com/shorts/${videoId}`;
        const response = await axios.head(url, {
            maxRedirects: 0,
            validateStatus: (status) => status >= 200 && status < 400,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            }
        });
        return response.status === 200;
    } catch (err) {
        return false;
    }
}

async function revisarYoutubeYNotificar(sock) {
    const config = cargarMonitorsConfig();
    const channels = config.youtube.channels;
    const channelsIds = Object.keys(channels);
    
    if (channelsIds.length === 0) return;
    
    console.log(`YouTube Monitor: revisando ${channelsIds.length} canales...`);
    const state = cargarYoutubeState();
    
    for (const channelId of channelsIds) {
        try {
            const channelConfig = channels[channelId];
            const chats = channelConfig.chats || [];
            if (chats.length === 0) continue;
            
            const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
            const { data: xml } = await axios.get(rssUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                },
                timeout: 10000
            });
            
            const videos = parseYoutubeRss(xml);
            if (videos.length === 0) continue;
            
            if (!state.channels[channelId]) {
                state.channels[channelId] = {
                    lastVideoIds: videos.slice(-10).map(v => v.id),
                    updatedAt: new Date().toISOString()
                };
                continue;
            }
            
            const channelState = state.channels[channelId];
            if (!channelState.lastVideoIds) channelState.lastVideoIds = [];
            
            let stateUpdated = false;
            
            for (const video of videos) {
                if (channelState.lastVideoIds.includes(video.id)) {
                    continue;
                }
                
                const isShort = await isYoutubeShort(video.id);
                const prefix = isShort ? "🎥 *¡NUEVO SHORT EN YOUTUBE!*" : "🎬 *¡NUEVO VIDEO EN YOUTUBE!*";
                const messageText = [
                    prefix,
                    "",
                    `#️⃣ *Canal:* ${channelConfig.channelName}`,
                    `📝 *Título:* ${video.title}`,
                    `🔗 *Enlace:* ${video.url}`,
                ].join("\n");
                
                for (const chatJid of chats) {
                    try {
                        await sock.sendMessage(chatJid, { text: messageText });
                        await new Promise(r => setTimeout(r, 500));
                    } catch (sendErr) {
                        console.error(`Error enviando aviso YT a ${chatJid}:`, sendErr.message);
                    }
                }
                
                channelState.lastVideoIds.push(video.id);
                stateUpdated = true;
            }
            
            if (channelState.lastVideoIds.length > 15) {
                channelState.lastVideoIds = channelState.lastVideoIds.slice(-15);
            }
            
            if (stateUpdated) {
                channelState.updatedAt = new Date().toISOString();
                guardarYoutubeState(state);
            }
            
        } catch (err) {
            console.error(`Error monitoreando canal de YouTube ${channelId}:`, err.message);
        }
    }
}

function iniciarMonitorYoutube(sock, intervalMs = 180_000) {
    if (youtubeInterval) return;
    console.log("YouTube Monitor: Iniciando servicio...");
    
    revisarYoutubeYNotificar(sock).catch(err => console.error("Error en revisión inicial YouTube:", err.message));
    
    youtubeInterval = setInterval(() => {
        revisarYoutubeYNotificar(sock).catch(err => console.error("Error en revisión YouTube:", err.message));
    }, intervalMs);
}

function detenerMonitorYoutube() {
    if (youtubeInterval) {
        clearInterval(youtubeInterval);
        youtubeInterval = null;
        console.log("YouTube Monitor: Servicio detenido.");
    }
}

async function activarCanalYoutube(sock, chatJid, input) {
    try {
        const info = await resolveChannelInfo(input);
        const config = cargarMonitorsConfig();
        
        if (!config.youtube.channels[info.channelId]) {
            config.youtube.channels[info.channelId] = {
                channelName: info.channelName,
                chats: []
            };
        }
        
        const channel = config.youtube.channels[info.channelId];
        if (!channel.chats.includes(chatJid)) {
            channel.chats.push(chatJid);
        }
        
        guardarMonitorsConfig(config);
        
        const state = cargarYoutubeState();
        if (!state.channels[info.channelId]) {
            try {
                const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${info.channelId}`;
                const { data: xml } = await axios.get(rssUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    timeout: 8000
                });
                const videos = parseYoutubeRss(xml);
                state.channels[info.channelId] = {
                    lastVideoIds: videos.slice(-10).map(v => v.id),
                    updatedAt: new Date().toISOString()
                };
                guardarYoutubeState(state);
            } catch (rssErr) {
                console.error("No se pudo pre-cargar estado de videos:", rssErr.message);
                state.channels[info.channelId] = {
                    lastVideoIds: [],
                    updatedAt: new Date().toISOString()
                };
                guardarYoutubeState(state);
            }
        }
        
        iniciarMonitorYoutube(sock);
        
        await sock.sendMessage(chatJid, {
            text: `✅ *Monitoreo de YouTube Activado*\n\n📺 *Canal:* ${info.channelName}\n🆔 *ID:* ${info.channelId}\n🔔 Recibirás notificaciones cuando suban nuevos videos o Shorts.`
        });
        
    } catch (err) {
        console.error("Error activarCanalYoutube:", err.message);
        await sock.sendMessage(chatJid, {
            text: `❌ *Error al activar:* ${err.message}`
        });
    }
}

async function desactivarCanalYoutube(sock, chatJid, input) {
    try {
        const cleanInput = input.trim();
        const config = cargarMonitorsConfig();
        let foundChannelId = null;
        let channelName = "";
        
        if (config.youtube.channels[cleanInput]) {
            foundChannelId = cleanInput;
            channelName = config.youtube.channels[cleanInput].channelName;
        } else {
            try {
                const resolved = await resolveChannelInfo(cleanInput);
                if (config.youtube.channels[resolved.channelId]) {
                    foundChannelId = resolved.channelId;
                    channelName = resolved.channelName;
                }
            } catch {
                for (const id of Object.keys(config.youtube.channels)) {
                    if (config.youtube.channels[id].channelName.toLowerCase().includes(cleanInput.toLowerCase())) {
                        foundChannelId = id;
                        channelName = config.youtube.channels[id].channelName;
                        break;
                    }
                }
            }
        }
        
        if (!foundChannelId || !config.youtube.channels[foundChannelId]) {
            await sock.sendMessage(chatJid, {
                text: `❌ No se encontró ningún canal monitoreado que coincida con "${cleanInput}".`
            });
            return;
        }
        
        const channel = config.youtube.channels[foundChannelId];
        channel.chats = channel.chats.filter(c => c !== chatJid);
        
        if (channel.chats.length === 0) {
            delete config.youtube.channels[foundChannelId];
            
            const state = cargarYoutubeState();
            if (state.channels[foundChannelId]) {
                delete state.channels[foundChannelId];
                guardarYoutubeState(state);
            }
        }
        
        guardarMonitorsConfig(config);
        
        await sock.sendMessage(chatJid, {
            text: `❌ *Monitoreo de YouTube Desactivado*\n\n📺 *Canal:* ${channelName}\nSe han detenido los avisos para este chat.`
        });
        
    } catch (err) {
        console.error("Error desactivarCanalYoutube:", err.message);
        await sock.sendMessage(chatJid, {
            text: `❌ *Error al desactivar:* ${err.message}`
        });
    }
}

async function listarCanalesYoutube(sock, chatJid) {
    try {
        const config = cargarMonitorsConfig();
        const monitored = [];
        
        for (const id of Object.keys(config.youtube.channels)) {
            const channel = config.youtube.channels[id];
            if (channel.chats.includes(chatJid)) {
                monitored.push(`• *${channel.channelName}* (ID: \`${id}\`)`);
            }
        }
        
        if (monitored.length === 0) {
            await sock.sendMessage(chatJid, {
                text: `📺 No hay ningún canal de YouTube activo en este chat.\nUsa: *!activaryt <url del canal>*`
            });
            return;
        }
        
        await sock.sendMessage(chatJid, {
            text: `📺 *Canales de YouTube Monitoreados en este chat:*\n\n${monitored.join("\n")}`
        });
        
    } catch (err) {
        console.error("Error listarCanalesYoutube:", err.message);
    }
}

module.exports = {
    resolveChannelInfo,
    parseYoutubeRss,
    isYoutubeShort,
    iniciarMonitorYoutube,
    detenerMonitorYoutube,
    activarCanalYoutube,
    desactivarCanalYoutube,
    listarCanalesYoutube,
    cargarMonitorsConfig
};
