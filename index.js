import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import mqtt from 'mqtt';
import eWeLink from 'ewelink-api-next';
import { Gpio } from 'pigpio';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, 'static.env') });

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;

// --- ID УСТРОЙСТВ EWeLink ---
const DEVICE_ID_DOOR = '100187b85f';
const DEVICE_ID_TEMP = 'a4801640db';

// Переменная для хранения токена
let globalEwelinkToken = '';

// --- Конфигурация MQTT ---
const MQTT_HOST = '192.168.15.138';
const MQTT_TOPIC_SONOFF = 'sonoff4ch';
const MQTT_TOPIC_LED = 'sonoff_l1';

// --- Конфигурация eWeLink ---
const EWELINK_APP_ID = process.env.EWELINK_APP_ID || 'Kh6th5xrkBgAgI5Jj17TBn9R3WjAE7CF';
const EWELINK_APP_SECRET = process.env.EWELINK_APP_SECRET || '7brXbp7Vi3AcxOIUQjB4gdITbinOjbId';
const EWELINK_REGION = process.env.EWELINK_REGION || 'eu';
const EWELINK_REDIRECT_URL = `http://localhost:${PORT}/oauth/callback`;

// --- Конфигурация GPIO ---
const PIN_MOTION = 17; 
const PIN_LIGHT = 27;  

const ewelinkClient = new eWeLink.WebAPI({
    appId: EWELINK_APP_ID,
    appSecret: EWELINK_APP_SECRET,
    region: EWELINK_REGION,
    logObj: eWeLink.createLogger(EWELINK_REGION)
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// --- Состояние системы ---
const systemState = {
    temperature: '--', 
    motion: false,     
    light: false,      
    smoke: false,      
    door: false,       
    lock: false,
    battery: 85,
    lamp1: false,
    lamp2: false,
    fan: false,
    rgbPower: false,
    rgbColor: '#ff0000',
    haBridgeStatus: 'Ready',
    lastUpdate: Date.now(),
};

// --- Инициализация GPIO ---
let motionSensor;
let lightSensor;

function initGpio() {
    console.log('[GPIO] Инициализация датчиков через pigpio...');
    try {
        motionSensor = new Gpio(PIN_MOTION, { mode: Gpio.INPUT, pullUpDown: Gpio.PUD_DOWN });
        motionSensor.on('alert', (level) => {
            systemState.motion = (level === 1);
            console.log(`[GPIO] Датчик движения: ${systemState.motion ? 'ДВИЖЕНИЕ' : 'ПОКОЙ'}`);
            broadcastState();
        });

        lightSensor = new Gpio(PIN_LIGHT, { mode: Gpio.INPUT, pullUpDown: Gpio.PUD_DOWN });
        lightSensor.on('alert', (level) => {
            systemState.light = (level === 1);
            console.log(`[GPIO] Датчик света: ${systemState.light ? 'СВЕТЛО' : 'ТЕМНО'}`);
            broadcastState();
        });
        console.log('[GPIO] Датчики успешно инициализированы!');
    } catch (err) {
        console.error('[GPIO] Критическая ошибка:', err.message);
    }
}

// --- MQTT соединение ---
const mqttClient = mqtt.connect(`mqtt://${MQTT_HOST}:1883`);

mqttClient.on('connect', () => {
    console.log('[MQTT] Подключено к брокеру', MQTT_HOST);
    mqttClient.subscribe(`stat/${MQTT_TOPIC_SONOFF}/POWER1`);
    mqttClient.subscribe(`stat/${MQTT_TOPIC_SONOFF}/POWER2`);
    mqttClient.subscribe(`stat/${MQTT_TOPIC_SONOFF}/POWER3`);
    mqttClient.subscribe(`tele/${MQTT_TOPIC_LED}/STATE`);
});

mqttClient.on('message', (topic, message) => {
    const msg = message.toString();
    let changed = false;
    if (topic === `stat/${MQTT_TOPIC_SONOFF}/POWER1`) { systemState.fan = (msg === 'ON'); changed = true; }
    if (topic === `stat/${MQTT_TOPIC_SONOFF}/POWER2`) { systemState.lamp1 = (msg === 'ON'); changed = true; }
    if (topic === `stat/${MQTT_TOPIC_SONOFF}/POWER3`) { systemState.lamp2 = (msg === 'ON'); changed = true; }
    if (topic === `tele/${MQTT_TOPIC_LED}/STATE`) {
        try {
            const data = JSON.parse(msg);
            if (data.POWER !== undefined) { systemState.rgbPower = (data.POWER === 'ON'); changed = true; }
            if (data.Color) {
                const newColor = data.Color.startsWith('#') ? data.Color : '#' + data.Color;
                if (systemState.rgbColor !== newColor) { systemState.rgbColor = newColor; changed = true; }
            }
        } catch (e) {}
    }
    if (changed) broadcastState();
});

// --- Авторизация eWeLink ---
async function generateLoginUrl() {
    try {
        console.log('\n⚠️ ТРЕБУЕТСЯ АВТОРИЗАЦИЯ eWeLink. Ссылка:\n');
        const loginUrl = await ewelinkClient.oauth.createLoginUrl({
            redirectUrl: EWELINK_REDIRECT_URL,
            grantType: 'authorization_code',
            state: 'iot-dashboard-auth'
        });
        console.log(loginUrl + '\n');
    } catch (error) {
        console.error('[eWeLink] Ошибка генерации ссылки:', error.message);
    }
}

app.get('/oauth/callback', async (req, res) => {
    const { code } = req.query;
    if (!code) return res.status(400).send('Ошибка: нет кода.');

    try {
        const body = {
            clientId: EWELINK_APP_ID,
            clientSecret: EWELINK_APP_SECRET,
            grantType: 'authorization_code',
            code: code,
            redirectUrl: EWELINK_REDIRECT_URL
        };
        const bodyString = JSON.stringify(body);
        const sign = crypto.createHmac('sha256', EWELINK_APP_SECRET).update(bodyString).digest('base64');
        
        const response = await fetch('https://eu-apia.coolkit.cc/v2/user/oauth/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Sign ${sign}`,
                'X-CK-Appid': EWELINK_APP_ID 
            },
            body: bodyString
        });

        const tokenData = await response.json();
        if (tokenData.error !== 0) throw new Error(`Ошибка API: ${JSON.stringify(tokenData)}`);
        
        console.log('[eWeLink] Успешный вход! Токен получен.');
        
        // Сохраняем токен в глобальную переменную
        globalEwelinkToken = tokenData.data.at;
        const userApiKey = tokenData.data.user?.apikey || tokenData.data.userApiKey || '';
        
        await connectEwelinkWebSocket(tokenData.data, userApiKey);
        await fetchDevicesStateDirectly(); // Запрашиваем данные через fetch

        res.send('<h1>Успешно!</h1><p>Авторизация завершена.</p>');

    } catch (error) {
        console.error('[eWeLink] Ошибка токена:', error.message);
        res.status(500).send('Ошибка авторизации.');
    }
});

// --- WebSocket eWeLink (СЛУШАЕМ СОБЫТИЯ) ---
async function connectEwelinkWebSocket(tokenData, userApiKey) {
    const wsClient = new eWeLink.Ws({
        appId: EWELINK_APP_ID,
        appSecret: EWELINK_APP_SECRET,
        region: EWELINK_REGION
    });

    const ws = await wsClient.Connect.create({
        appId: EWELINK_APP_ID,
        at: tokenData.at,
        region: EWELINK_REGION,
        userApiKey: userApiKey
    });

    console.log('[eWeLink] WebSocket подключен. Ждем событий...');

    ws.on('message', (data) => {
        let rawText = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        
        try {
            const msg = JSON.parse(rawText);
            if (msg.action === 'update' && msg.params) {
                parseEwelinkParams(msg.params);
            }
        } catch (e) {}
    });
}

// --- ПРЯМОЙ ЗАПРОС СОСТОЯНИЯ УСТРОЙСТВ ЧЕРЕЗ FETCH ---
async function fetchDevicesStateDirectly() {
    try {
        console.log('[eWeLink] Запрашиваем состояние датчиков напрямую через API...');
        
        const headers = {
            'Authorization': `Bearer ${globalEwelinkToken}`,
            'Content-Type': 'application/json'
        };

        // Запрос для датчика двери
        const doorRes = await fetch(`https://eu-apia.coolkit.cc/v2/device/${DEVICE_ID_DOOR}`, { headers });
        const doorData = await doorRes.json();
        if (doorData && doorData.data) {
            console.log('[eWeLink] Данные датчика двери:', doorData.data.params);
            parseEwelinkParams(doorData.data.params);
        } else {
            console.log('[eWeLink] Не удалось получить данные двери:', doorData);
        }

        // Запрос для датчика температуры
        const tempRes = await fetch(`https://eu-apia.coolkit.cc/v2/device/${DEVICE_ID_TEMP}`, { headers });
        const tempData = await tempRes.json();
        if (tempData && tempData.data) {
            console.log('[eWeLink] Данные датчика температуры:', tempData.data.params);
            parseEwelinkParams(tempData.data.params);
        } else {
            console.log('[eWeLink] Не удалось получить данные температуры:', tempData);
        }
        
        broadcastState();

    } catch (err) {
        console.error('[eWeLink] Ошибка прямого запроса:', err.message);
    }
}

// Функция для разбора параметров от eWeLink
function parseEwelinkParams(params) {
    let changed = false;

    if (params.door !== undefined) { systemState.door = (params.door === 1 || params.door === 'on'); changed = true; }
    else if (params.contact !== undefined) { systemState.door = (params.contact === 1 || params.contact === 'on'); changed = true; }

    if (params.temperature !== undefined) { systemState.temperature = params.temperature; changed = true; }
    else if (params.currentTemperature !== undefined) { systemState.temperature = params.currentTemperature; changed = true; }

    if (params.battery !== undefined) { systemState.battery = params.battery; changed = true; }

    if (changed) {
        console.log('[eWeLink] Состояние обновлено:', params);
        broadcastState();
    }
}

// --- Вспомогательные функции ---
function broadcastState() {
    systemState.lastUpdate = Date.now();
    const data = JSON.stringify({ type: 'STATE_UPDATE', payload: systemState });
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) client.send(data);
    });
}

function sendTo(ws, msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

function handleChannelToggle(channelNumber, currentState) {
    const topic = `cmnd/${MQTT_TOPIC_SONOFF}/POWER${channelNumber}`;
    mqttClient.publish(topic, currentState ? 'OFF' : 'ON');
}

// --- REST endpoints ---
app.get('/api/state', (req, res) => res.json(systemState));
app.get('/api/pi', (req, res) => {
    let tempC = null;
    try { tempC = (parseFloat(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000).toFixed(1); } catch { }
    res.json({ tempC, uptime: os.uptime(), memFree: os.freemem(), memTotal: os.totalmem() });
});

// --- WebSocket сервер ---
wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    sendTo(ws, { type: 'STATE_UPDATE', payload: systemState });

    ws.on('message', async (raw) => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { return sendTo(ws, { type: 'ERROR', message: 'invalid JSON' }); }

        try {
            switch (parsed.action) {
                case 'TOGGLE_LAMP_1': handleChannelToggle(2, systemState.lamp1); break;
                case 'TOGGLE_LAMP_2': handleChannelToggle(3, systemState.lamp2); break;
                case 'TOGGLE_FAN': handleChannelToggle(1, systemState.fan); break;
                case 'TOGGLE_RGB': mqttClient.publish(`cmnd/${MQTT_TOPIC_LED}/POWER`, systemState.rgbPower ? 'OFF' : 'ON'); break;
                case 'SET_RGB_COLOR': 
                    if (/^#[0-9a-fA-F]{6}$/.test(parsed.color || '')) mqttClient.publish(`cmnd/${MQTT_TOPIC_LED}/Color`, parsed.color);
                    break;
                case 'TOGGLE_LOCK': mqttClient.publish(`cmnd/smart_lock/POWER`, systemState.lock ? 'OFF' : 'ON'); break;
                case 'ALL_OFF': 
                    mqttClient.publish(`cmnd/${MQTT_TOPIC_SONOFF}/POWER1`, 'OFF');
                    mqttClient.publish(`cmnd/${MQTT_TOPIC_SONOFF}/POWER2`, 'OFF');
                    mqttClient.publish(`cmnd/${MQTT_TOPIC_SONOFF}/POWER3`, 'OFF');
                    mqttClient.publish(`cmnd/${MQTT_TOPIC_LED}/POWER`, 'OFF');
                    systemState.lamp1 = systemState.lamp2 = systemState.fan = systemState.rgbPower = false;
                    broadcastState();
                    break;
                case 'TRIGGER_SMOKE': 
                    systemState.smoke = true;
                    broadcastState();
                    setTimeout(() => { systemState.smoke = false; broadcastState(); }, 5000);
                    break;
                case 'PING': sendTo(ws, { type: 'PONG', t: Date.now() }); break;
            }
        } catch (err) { sendTo(ws, { type: 'ERROR', message: err.message }); }
    });
});

setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] IoT Dashboard запущен. Локально: http://localhost:${PORT}`);
    initGpio();
    generateLoginUrl(); 
});

function cleanup() {
    try {
        if (motionSensor) motionSensor.disableAlert();
        if (lightSensor) lightSensor.disableAlert();
    } catch (e) {}
    process.exit(0);
}

process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);
