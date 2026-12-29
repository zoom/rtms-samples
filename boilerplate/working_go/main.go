package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/ioutil"
	"log"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/joho/godotenv"
)

var activeConnections = make(map[string]map[string]*websocket.Conn)
var activeConnectionsMu sync.Mutex
var signalingInFlight = make(map[string]bool)
var signalingWriteLocks = make(map[string]*sync.Mutex)
var mediaTypesFlag = 11

var mediaDefinitions = []struct {
	name string
	flag int
}{
	{"audio", 1},
	{"video", 2},
	{"deskshare", 4},
	{"transcript", 8},
	{"chat", 16},
}

type ZoomWebhookPayload struct {
	Event   string                 `json:"event"`
	Payload map[string]interface{} `json:"payload"`
}

func generateSignature(clientID, meetingUUID, streamID, clientSecret string) string {
	message := fmt.Sprintf("%s,%s,%s", clientID, meetingUUID, streamID)
	mac := hmac.New(sha256.New, []byte(clientSecret))
	mac.Write([]byte(message))
	return hex.EncodeToString(mac.Sum(nil))
}

func mediaParamsFor(mediaName string) map[string]interface{} {
	params := map[string]interface{}{
		"audio":      map[string]interface{}{"content_type": 2, "sample_rate": 1, "channel": 1, "codec": 1, "data_opt": 1, "send_rate": 100},
		"video":      map[string]interface{}{"content_type": 3, "codec": 7, "data_opt": 3, "resolution": 2, "fps": 25},
		"deskshare":  map[string]interface{}{"content_type": 3, "codec": 5, "resolution": 2, "fps": 1},
		"transcript": map[string]interface{}{"content_type": 5, "src_language": 9, "enable_lid": true},
		"chat":       map[string]interface{}{"content_type": 5},
	}
	return map[string]interface{}{mediaName: params[mediaName]}
}

func writeSignalingJSON(streamID string, conn *websocket.Conn, payload interface{}) error {
	activeConnectionsMu.Lock()
	writeLock, ok := signalingWriteLocks[streamID]
	if !ok {
		writeLock = &sync.Mutex{}
		signalingWriteLocks[streamID] = writeLock
	}
	activeConnectionsMu.Unlock()

	writeLock.Lock()
	defer writeLock.Unlock()
	return conn.WriteJSON(payload)
}

// selectWebSocketURL returns the first ws/wss entry. RTMS protocol V2 can list
// several comma-separated URLs for one endpoint, for example
// "wss://host/ws,srt://host:port".
func selectWebSocketURL(value string) string {
	for _, candidate := range strings.Split(value, ",") {
		candidate = strings.TrimSpace(candidate)
		if strings.HasPrefix(candidate, "wss://") || strings.HasPrefix(candidate, "ws://") {
			return candidate
		}
	}
	return ""
}

// mediaServerURL reads media_server.server_urls, which is usually keyed by
// media type. V2 may instead return one string that serves every media type.
func mediaServerURL(serverURLs interface{}, mediaName string) string {
	switch urls := serverURLs.(type) {
	case string:
		return urls
	case map[string]interface{}:
		value, _ := urls[mediaName].(string)
		return value
	}
	return ""
}

func connectToMediaWebSocket(mediaURL, meetingUUID, streamID, clientID, clientSecret string, signalingConn *websocket.Conn, mediaName string, mediaType int) {
	wsMediaURL := selectWebSocketURL(mediaURL)
	if wsMediaURL == "" {
		log.Printf("No WebSocket URL in %s media URL %s", mediaName, mediaURL)
		return
	}
	log.Printf("Connecting to %s media WebSocket at %s", mediaName, wsMediaURL)
	ws, _, err := websocket.DefaultDialer.Dial(wsMediaURL, nil)
	if err != nil {
		log.Printf("Error connecting to media WS: %v", err)
		return
	}
	activeConnectionsMu.Lock()
	if _, ok := activeConnections[streamID]; !ok {
		activeConnections[streamID] = make(map[string]*websocket.Conn)
	}
	activeConnections[streamID][mediaName] = ws
	activeConnectionsMu.Unlock()

	signature := generateSignature(clientID, meetingUUID, streamID, clientSecret)
	handshake := map[string]interface{}{
		"msg_type":         3,
		"protocol_version": 2,
		"meeting_uuid":     meetingUUID,
		"rtms_stream_id":   streamID,
		"signature":        signature,
		"media_type":       mediaType,
		"media_params":     mediaParamsFor(mediaName),
	}
	if err := ws.WriteJSON(handshake); err != nil {
		log.Printf("Failed to send %s media handshake: %v", mediaName, err)
		return
	}

	go func() {
		defer ws.Close()
		defer func() {
			activeConnectionsMu.Lock()
			if conns, ok := activeConnections[streamID]; ok {
				delete(conns, mediaName)
			}
			activeConnectionsMu.Unlock()
		}()
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				log.Printf("Media WS read error: %v", err)
				break
			}

			//log.Printf("Received message from media WebSocket: %s", msg)

			var parsed map[string]interface{}
			if err := json.Unmarshal(msg, &parsed); err != nil {
				log.Printf("Failed to parse message: %v", err)
				continue
			}

			msgTypeFloat, ok := parsed["msg_type"].(float64)
			if !ok {
				log.Println("Invalid or missing msg_type")
				continue
			}
			msgType := int(msgTypeFloat)

			switch msgType {
			case 4:
				if statusCode, ok := parsed["status_code"].(float64); ok && int(statusCode) == 0 {
					if err := writeSignalingJSON(streamID, signalingConn, map[string]interface{}{
						"msg_type":       7,
						"rtms_stream_id": streamID,
					}); err != nil {
						log.Printf("Failed to send CLIENT_READY_ACK for %s: %v", mediaName, err)
					}
					log.Printf("%s media handshake successful; CLIENT_READY_ACK sent", mediaName)
				} else {
					log.Printf("%s media handshake failed: %s", mediaName, msg)
				}
			case 12:
				timestamp := parsed["timestamp"]
				ws.WriteJSON(map[string]interface{}{
					"msg_type":  13,
					"timestamp": timestamp,
				})
				log.Println("Responded to Media KEEP_ALIVE_REQ")
			case 14:
				log.Println("Received AUDIO data:")
				//jsonMsg, _ := json.MarshalIndent(parsed, "", "  ")
				//log.Println(string(jsonMsg))
			case 15:
				log.Println("Received VIDEO data:")
				//jsonMsg, _ := json.MarshalIndent(parsed, "", "  ")
				//log.Println(string(jsonMsg))
			case 16:
				log.Println("Received SCREEN SHARE data:")
			case 17:
				log.Println("Received TRANSCRIPT data:")
				//jsonMsg, _ := json.MarshalIndent(parsed, "", "  ")
				//log.Println(string(jsonMsg))
			case 18:
				log.Println("Received CHAT data:")
			default:
				log.Printf("Unhandled msg_type: %d", msgType)
			}
		}
	}()

}

func connectToSignalingWebSocket(serverURL, meetingUUID, streamID, clientID, clientSecret string) {
	activeConnectionsMu.Lock()
	if signalingInFlight[streamID] {
		activeConnectionsMu.Unlock()
		log.Printf("Duplicate signaling handshake blocked for stream %s", streamID)
		return
	}
	if conns, ok := activeConnections[streamID]; ok && conns["signaling"] != nil {
		activeConnectionsMu.Unlock()
		log.Printf("Active signaling socket already exists for stream %s", streamID)
		return
	}
	signalingInFlight[streamID] = true
	activeConnectionsMu.Unlock()

	// RTMS V2 server_urls can list wss:// and srt:// entries; signaling uses wss://.
	signalingURL := selectWebSocketURL(serverURL)
	if signalingURL == "" {
		activeConnectionsMu.Lock()
		delete(signalingInFlight, streamID)
		activeConnectionsMu.Unlock()
		log.Printf("No WebSocket signaling URL in server_urls %s", serverURL)
		return
	}
	log.Printf("Connecting to signaling WebSocket at %s", signalingURL)
	ws, _, err := websocket.DefaultDialer.Dial(signalingURL, nil)
	if err != nil {
		activeConnectionsMu.Lock()
		delete(signalingInFlight, streamID)
		activeConnectionsMu.Unlock()
		log.Printf("Error connecting to signaling WS: %v", err)
		return
	}
	activeConnectionsMu.Lock()
	if _, ok := activeConnections[streamID]; !ok {
		activeConnections[streamID] = make(map[string]*websocket.Conn)
	}
	activeConnections[streamID]["signaling"] = ws
	activeConnectionsMu.Unlock()

	signature := generateSignature(clientID, meetingUUID, streamID, clientSecret)
	handshake := map[string]interface{}{
		"msg_type":         1,
		"protocol_version": 2, // RTMS protocol V2; must match the data handshake
		"meeting_uuid":     meetingUUID,
		"rtms_stream_id":   streamID,
		"sequence":         rand.Intn(1e9),
		"signature":        signature,
		"buffer_data":      false,
	}
	ws.WriteJSON(handshake)

	go func() {
		defer ws.Close()
		defer func() {
			activeConnectionsMu.Lock()
			delete(signalingInFlight, streamID)
			if conns, ok := activeConnections[streamID]; ok {
				delete(conns, "signaling")
				if len(conns) == 0 {
					delete(activeConnections, streamID)
				}
			}
			activeConnectionsMu.Unlock()
		}()
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				log.Printf("Signaling WS read error: %v", err)
				break
			}
			var parsed map[string]interface{}
			json.Unmarshal(msg, &parsed)
			log.Printf("Signaling Message: %s", msg)

			switch int(parsed["msg_type"].(float64)) {
			case 2:
				activeConnectionsMu.Lock()
				delete(signalingInFlight, streamID)
				activeConnectionsMu.Unlock()
				if parsed["status_code"].(float64) == 0 {
					var serverURLs interface{}
					if mediaServer, ok := parsed["media_server"].(map[string]interface{}); ok {
						serverURLs = mediaServer["server_urls"]
					}
					for _, media := range mediaDefinitions {
						if mediaTypesFlag&media.flag == 0 {
							continue
						}
						mediaURL := mediaServerURL(serverURLs, media.name)
						if mediaURL == "" {
							log.Printf("No %s media URL returned for stream %s", media.name, streamID)
							continue
						}
						go connectToMediaWebSocket(mediaURL, meetingUUID, streamID, clientID, clientSecret, ws, media.name, media.flag)
					}
				} else {
					log.Printf("Signaling handshake failed for stream %s: status=%v reason=%v", streamID, parsed["status_code"], parsed["reason"])
				}
			case 12:
				writeSignalingJSON(streamID, ws, map[string]interface{}{
					"msg_type":  13,
					"timestamp": parsed["timestamp"],
				})
			}
		}
	}()
}

func webhookHandler(clientID, clientSecret, zoomToken string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, _ := ioutil.ReadAll(r.Body)
		var payload ZoomWebhookPayload
		json.Unmarshal(body, &payload)

		event := payload.Event
		data := payload.Payload

		if event != "endpoint.url_validation" && !verifyZoomWebhook(r, body, zoomToken) {
			status := http.StatusUnauthorized
			if zoomToken == "" {
				status = http.StatusInternalServerError
			}
			http.Error(w, "invalid Zoom webhook", status)
			return
		}

		if event == "endpoint.url_validation" {
			plainToken, ok := data["plainToken"].(string)
			if !ok || !isValidPlainToken(plainToken) {
				http.Error(w, "invalid plain token", http.StatusBadRequest)
				return
			}
			hash := hmac.New(sha256.New, []byte(zoomToken))
			hash.Write([]byte(plainToken))
			encrypted := hex.EncodeToString(hash.Sum(nil))
			resp := map[string]string{
				"plainToken":     plainToken,
				"encryptedToken": encrypted,
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(resp)
			return
		}

		// Flush Zoom's acknowledgement before starting any RTMS lifecycle work.
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		log.Printf("Webhook acknowledged: %s", string(body))

		if event == "meeting.rtms_started" {
			meetingUUID := data["meeting_uuid"].(string)
			streamID := data["rtms_stream_id"].(string)
			serverURL := data["server_urls"].(string)
			connectToSignalingWebSocket(serverURL, meetingUUID, streamID, clientID, clientSecret)
		}

		if event == "meeting.rtms_stopped" {
			streamID := data["rtms_stream_id"].(string)
			activeConnectionsMu.Lock()
			delete(signalingInFlight, streamID)
			delete(signalingWriteLocks, streamID)
			conns, ok := activeConnections[streamID]
			if ok {
				for _, conn := range conns {
					conn.Close()
				}
				delete(activeConnections, streamID)
			}
			activeConnectionsMu.Unlock()
		}
	}
}

func verifyZoomWebhook(r *http.Request, body []byte, secretToken string) bool {
	if secretToken == "" {
		return false
	}
	signature := r.Header.Get("x-zm-signature")
	timestamp := r.Header.Get("x-zm-request-timestamp")
	timestampSeconds, err := strconv.ParseInt(timestamp, 10, 64)
	if signature == "" || err != nil {
		return false
	}
	toleranceSeconds := int64(300)
	if configured := os.Getenv("WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS"); configured != "" {
		if parsed, parseErr := strconv.ParseInt(configured, 10, 64); parseErr == nil {
			toleranceSeconds = parsed
		}
	}
	if toleranceSeconds > 0 && absInt64(time.Now().Unix()-timestampSeconds) > toleranceSeconds {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secretToken))
	mac.Write([]byte("v0:" + timestamp + ":"))
	mac.Write(body)
	expected := []byte("v0=" + hex.EncodeToString(mac.Sum(nil)))
	return hmac.Equal([]byte(signature), expected)
}

func absInt64(value int64) int64 {
	if value < 0 {
		return -value
	}
	return value
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--healthcheck" {
		port := os.Getenv("PORT")
		if port == "" {
			port = "3000"
		}
		conn, err := net.DialTimeout("tcp", "127.0.0.1:"+port, 2*time.Second)
		if err != nil {
			os.Exit(1)
		}
		_ = conn.Close()
		os.Exit(0)
	}

	godotenv.Load()

	configuredMedia := strings.TrimSpace(os.Getenv("RTMS_MEDIA_TYPES"))
	if configuredMedia == "" {
		log.Fatal("RTMS_MEDIA_TYPES is required (for example: audio,video,transcript)")
	}
	mediaTypesFlag = 0
	seenMedia := make(map[string]bool)
	for _, rawName := range strings.Split(configuredMedia, ",") {
		name := strings.ToLower(strings.TrimSpace(rawName))
		if seenMedia[name] {
			log.Fatalf("RTMS_MEDIA_TYPES contains a duplicate type: %s", name)
		}
		seenMedia[name] = true
		found := false
		for _, media := range mediaDefinitions {
			publicName := media.name
			if publicName == "deskshare" {
				publicName = "screenshare"
			}
			if name == publicName {
				mediaTypesFlag |= media.flag
				found = true
				break
			}
		}
		if !found {
			log.Fatalf("Unsupported RTMS media type: %s", name)
		}
	}

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	zoomToken := os.Getenv("ZOOM_SECRET_TOKEN")
	clientID := os.Getenv("ZOOM_CLIENT_ID")
	clientSecret := os.Getenv("ZOOM_CLIENT_SECRET")
	webhookPath := os.Getenv("WEBHOOK_PATH")
	if webhookPath == "" {
		webhookPath = "/"
	}

	http.HandleFunc(webhookPath, webhookHandler(clientID, clientSecret, zoomToken))

	server := &http.Server{Addr: ":" + port}
	serverErrors := make(chan error, 1)
	go func() {
		log.Printf("Listening on :%s, webhook path: %s, split media types: %s", port, webhookPath, configuredMedia)
		serverErrors <- server.ListenAndServe()
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	select {
	case receivedSignal := <-signals:
		log.Printf("Received %s; shutting down", receivedSignal)
	case err := <-serverErrors:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("HTTP server failed: %v", err)
		}
		return
	}

	activeConnectionsMu.Lock()
	connections := activeConnections
	activeConnections = make(map[string]map[string]*websocket.Conn)
	activeConnectionsMu.Unlock()
	for _, streamConnections := range connections {
		for _, connection := range streamConnections {
			_ = connection.WriteControl(websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, "Server shutdown"),
				time.Now().Add(time.Second))
			_ = connection.Close()
		}
	}

	shutdownContext, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownContext); err != nil {
		log.Printf("HTTP shutdown failed: %v", err)
	}
}

func isValidPlainToken(token string) bool {
	if len(token) < 8 || len(token) > 256 {
		return false
	}
	for _, r := range token {
		if r < '!' || r > '~' {
			return false
		}
	}
	return true
}
