import WebSocket from "ws";
import { API, CONNECTION } from "../config.js";

const { WS_URL, KEY: API_KEY } = API;

class WebSocketService {
    constructor() {
        this.ws = null;
        this.reconnectTimeout = null;
        this.heartbeatInterval = null;
        this.shouldReconnect = false;
    }

    connect(tokens, symbols, messageHandler) {
        this.disconnect();
        this.shouldReconnect = true;
        const { cst, xsecurity } = tokens;
        const wsUrl = `${WS_URL}/connect`;

        const connectWS = () => {
            if (!this.shouldReconnect) return;
            const socket = new WebSocket(wsUrl, {
                headers: {
                    "X-SECURITY-TOKEN": xsecurity,
                    "X-CAP-API-KEY": API_KEY,
                    CST: cst,
                },
            });
            this.ws = socket;

            socket.on("open", () => {
                if (!this.shouldReconnect || this.ws !== socket) return;
                console.log("WebSocket connected");

                const subscriptionMessage = {
                    destination: "marketData.subscribe",
                    correlationId: "1",
                    cst,
                    securityToken: xsecurity,
                    payload: { epics: symbols },
                };
                socket.send(JSON.stringify(subscriptionMessage));
                this.heartbeatInterval = setInterval(() => {
                    if (socket.readyState !== WebSocket.OPEN) return;
                    socket.send(JSON.stringify({ destination: "ping", correlationId: "ping", cst, securityToken: xsecurity }));
                }, CONNECTION.WS_HEARTBEAT_MS);
            });

            socket.on("message", (data) => {
                if (this.shouldReconnect && this.ws === socket) messageHandler(data);
            });

            socket.on("error", (error) => {
                console.error("WebSocket error:", error.message);
            });

            socket.on("close", () => {
                if (this.ws !== socket) return;
                clearInterval(this.heartbeatInterval);
                this.heartbeatInterval = null;
                if (!this.shouldReconnect) return;
                console.log(`WebSocket disconnected, attempting to reconnect in ${CONNECTION.WS_RECONNECT_MS / 1000}s...`);
                this.reconnectTimeout = setTimeout(connectWS, CONNECTION.WS_RECONNECT_MS);
            });
        };

        connectWS();
        return this;
    }

    disconnect() {
        this.shouldReconnect = false;
        clearTimeout(this.reconnectTimeout);
        clearInterval(this.heartbeatInterval);
        this.reconnectTimeout = null;
        this.heartbeatInterval = null;
        if (this.ws) {
            const socket = this.ws;
            this.ws = null;
            socket.close();
        }
    }
}

export default new WebSocketService();
