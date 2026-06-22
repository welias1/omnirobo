/* =====================================================================
   OmniRobo Steuerung - app.js  (Bluetooth / Web Bluetooth)
   Passt zur Firmware OmniRobo_ESP32.ino (Nordic UART Service).

   Hinweis: Web Bluetooth laeuft in Chrome/Edge (Android/Desktop) und
   nur im sicheren Kontext (localhost oder HTTPS). Auf iPhone/Safari
   braucht es den Bluefy-Browser.
   ===================================================================== */

// --- BLE-Kennungen (muessen mit der Firmware uebereinstimmen) ---
const BLE_DEVICE_NAME   = "ESP32_OmniBot";
const UART_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const UART_RX_CHAR_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"; // App -> ESP32 (schreiben)
const UART_TX_CHAR_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"; // ESP32 -> App (Notify)

// Die App sendet nicht jeden Pixel sofort, sondern regelmaessig.
// SEND_INTERVAL_MS  = Takt der Sende-Schleife
// HEARTBEAT         = Sendet auch ohne Aenderung, damit der ESP32 weiss,
//                     dass die Verbindung lebt (Firmware-Timeout = 400 ms!)
const SEND_INTERVAL_MS      = 90;
const HEARTBEAT_INTERVAL_MS = 250;
const CHANGE_EPS            = 0.02;
const AUX_REPEAT_MS         = 180;

// --- BLE-Verbindung ---
let bleDevice = null;
let bleServer = null;
let bleRxChar = null;
let bleTxChar = null;          // NEU: Empfang vom ESP32

let isConnected  = false;
let isConnecting = false;
let isWriting    = false;

// Schreibwarteschlange: BLE kann nicht beliebig viele Schreibbefehle
// gleichzeitig verarbeiten, darum nacheinander.
let writeQueue = [];
let lastQueuedLine = "";

// Empfangspuffer: Notify-Pakete kommen in Stuecken, wir setzen Zeilen
// anhand von "\n" wieder zusammen.
let rxBuffer = "";

// --- HTML-Elemente (nach DOMContentLoaded gefuellt) ---
let connectBtn = null, emergencyBtn = null, logDiv = null;
let driveStateLabel = null, auxStateLabel = null, bleStateLabel = null;
let connectionBadge = null, connectionText = null;
let joystickBase = null, joystickStick = null;
let vxLabel = null, vyLabel = null, omegaLabel = null;
let rotateButtons = [], auxButtons = [];

// --- Steuerwerte fuer den ESP32 ---
// joyX = rechts/links, joyY = vor/zurueck, omega = Drehung
let joyX = 0, joyY = 0, omega = 0;

// Letzte gesendete Werte (fuer Aenderungserkennung + Heartbeat)
let lastSentVx = null, lastSentVy = null, lastSentOmega = null;
let lastJoySentMs = 0;

let joystickPointerId = null;
let joystickActive = false;

let activeRotateButton = null, activeRotatePointerId = null;

let activeAux = null, activeAuxButton = null, activeAuxPointerId = null;
let auxTimer = null;

let lastLogMessage = "", lastLogTime = 0;

/* =====================================================================
   Log
   ===================================================================== */
function addLog(message, type = "info") {
  if (!logDiv) return;
  const now = Date.now();
  if (message === lastLogMessage && now - lastLogTime < 500) return; // Spam-Schutz
  lastLogMessage = message;
  lastLogTime = now;

  const entry = document.createElement("p");
  entry.className = `log-entry ${type}`;
  entry.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  logDiv.appendChild(entry);
  logDiv.scrollTop = logDiv.scrollHeight;

  while (logDiv.childElementCount > 180) logDiv.removeChild(logDiv.firstChild);
}

/* =====================================================================
   UI-Status
   ===================================================================== */
function updateConnectionUI(state) {
  if (!connectionBadge || !connectionText || !connectBtn || !bleStateLabel) return;
  connectionBadge.classList.remove("connected", "connecting", "disconnected");

  if (state === "connected") {
    connectionBadge.classList.add("connected");
    connectionText.textContent = "Verbunden";
    bleStateLabel.textContent = "Verbunden";
    connectBtn.textContent = "Verbunden";
    connectBtn.disabled = true;
  } else if (state === "connecting") {
    connectionBadge.classList.add("connecting");
    connectionText.textContent = "Verbinde...";
    bleStateLabel.textContent = "Verbinde...";
    connectBtn.textContent = "Verbinde...";
    connectBtn.disabled = true;
  } else {
    connectionBadge.classList.add("disconnected");
    connectionText.textContent = "Nicht verbunden";
    bleStateLabel.textContent = "Getrennt";
    connectBtn.textContent = "Verbinden";
    connectBtn.disabled = false;
  }
}

function updateControlsEnabled() {
  const enabled = isConnected;
  if (emergencyBtn) emergencyBtn.disabled = !enabled;
  if (joystickBase) joystickBase.style.opacity = enabled ? "1" : "0.55";
  rotateButtons.forEach((b) => (b.disabled = !enabled));
  auxButtons.forEach((b) => (b.disabled = !enabled));
}

function setDriveState() {
  if (!driveStateLabel) return;
  const moving = Math.abs(joyX) > 0.01 || Math.abs(joyY) > 0.01 || Math.abs(omega) > 0.01;
  driveStateLabel.textContent = moving
    ? `vx=${joyX.toFixed(2)} vy=${joyY.toFixed(2)} w=${omega.toFixed(2)}`
    : "Stillstand";
}

function formatToolState(text) {
  if (text === "Z_UP") return "Spindel hoch";
  if (text === "Z_DOWN") return "Spindel runter";
  if (text === "GRIP_OPEN") return "Greifer auf";
  if (text === "GRIP_CLOSE") return "Greifer zu";
  return text || "Bereit";
}

function setAuxState(text) {
  if (auxStateLabel) auxStateLabel.textContent = formatToolState(text);
}

function updateReadout() {
  if (vxLabel) vxLabel.textContent = joyX.toFixed(2);
  if (vyLabel) vyLabel.textContent = joyY.toFixed(2);
  if (omegaLabel) omegaLabel.textContent = omega.toFixed(2);
  setDriveState();
}

/* =====================================================================
   Hilfen
   ===================================================================== */
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function deadband(v, t = 0.06) { return Math.abs(v) < t ? 0 : v; }

/* =====================================================================
   Verbinden
   ===================================================================== */
async function connectToESP32() {
  if (isConnecting || isConnected) return;

  if (!navigator.bluetooth) {
    addLog("Web Bluetooth nicht verfuegbar. Chrome/Edge (Android) oder Bluefy (iPhone) verwenden.", "error");
    return;
  }
  if (!window.isSecureContext) {
    addLog("Bitte ueber localhost oder HTTPS starten.", "error");
    return;
  }

  try {
    isConnecting = true;
    updateConnectionUI("connecting");
    addLog("Suche nach ESP32...", "info");

    bleDevice = await navigator.bluetooth.requestDevice({
      filters: [{ name: BLE_DEVICE_NAME }],
      optionalServices: [UART_SERVICE_UUID],
    });
    bleDevice.addEventListener("gattserverdisconnected", () => handleDisconnect(false));

    bleServer = await bleDevice.gatt.connect();
    const service = await bleServer.getPrimaryService(UART_SERVICE_UUID);
    bleRxChar = await service.getCharacteristic(UART_RX_CHAR_UUID);

    // NEU: Empfang vom ESP32 (Notify) abonnieren
    try {
      bleTxChar = await service.getCharacteristic(UART_TX_CHAR_UUID);
      await bleTxChar.startNotifications();
      bleTxChar.addEventListener("characteristicvaluechanged", handleNotification);
    } catch (e) {
      addLog("Hinweis: Rueckkanal (TX) nicht verfuegbar.", "warn");
      bleTxChar = null;
    }

    isConnected = true;
    updateConnectionUI("connected");
    updateControlsEnabled();
    addLog("BLE verbunden", "success");

    maybeSendJoy(true);
    enqueueLine("STATUS", "info");   // einmal Status anfragen
  } catch (err) {
    console.error(err);
    addLog("Verbindung fehlgeschlagen", "error");
    handleDisconnect(true);
  } finally {
    isConnecting = false;
    if (!isConnected) updateConnectionUI("disconnected");
  }
}

function handleDisconnect(silent = false) {
  isConnected = false;
  bleServer = null;
  bleRxChar = null;
  bleTxChar = null;
  isWriting = false;
  writeQueue = [];
  lastQueuedLine = "";
  rxBuffer = "";

  stopAuxHold(true);
  stopRotation(true);
  stopMotion(true);

  updateConnectionUI("disconnected");
  updateControlsEnabled();

  if (!silent) addLog("BLE getrennt", "warn");
}

/* =====================================================================
   Empfang vom ESP32
   ===================================================================== */
function handleNotification(event) {
  const value = event.target.value; // DataView
  let chunk = "";
  for (let i = 0; i < value.byteLength; i++) chunk += String.fromCharCode(value.getUint8(i));
  rxBuffer += chunk;

  let nl;
  while ((nl = rxBuffer.indexOf("\n")) >= 0) {
    const line = rxBuffer.slice(0, nl).trim();
    rxBuffer = rxBuffer.slice(nl + 1);
    if (line) handleEspLine(line);
  }
  if (rxBuffer.length > 200) rxBuffer = ""; // Schutz
}

function handleEspLine(line) {
  addLog(`ESP32: ${line}`, "info");

  // STATUS-Zeile auswerten, z.B.: "STATUS conn=1 drive=0,0,0 tool=idle"
  if (line.startsWith("STATUS")) {
    const m = line.match(/tool=(\S+)/);
    if (m && !activeAux) setAuxState(m[1] === "idle" ? "Bereit" : m[1]);
  }
}

/* =====================================================================
   Senden
   ===================================================================== */
function enqueueLine(line, logType = "command") {
  if (!isConnected || !bleRxChar) return;

  // Gleichen Befehl nicht doppelt einreihen, wenn er schon wartet.
  if (line === lastQueuedLine && writeQueue.length > 0) return;
  lastQueuedLine = line;

  if (writeQueue.length > 25) writeQueue = writeQueue.slice(-3); // Stau abbauen
  writeQueue.push({ line, logType });
  processQueue();
}

async function writeLine(line) {
  // Der ESP32-Parser wartet auf "\n".
  const payload = new TextEncoder().encode(line + "\n");
  if (typeof bleRxChar.writeValueWithoutResponse === "function")
    return bleRxChar.writeValueWithoutResponse(payload);
  if (typeof bleRxChar.writeValueWithResponse === "function")
    return bleRxChar.writeValueWithResponse(payload);
  if (typeof bleRxChar.writeValue === "function")
    return bleRxChar.writeValue(payload);
  throw new Error("Keine BLE-Schreibmethode verfuegbar.");
}

async function processQueue() {
  if (isWriting || !bleRxChar) return;
  isWriting = true;
  try {
    while (writeQueue.length > 0) {
      const item = writeQueue.shift();
      await writeLine(item.line);
      if (!item.line.startsWith("JOY ")) addLog(`Gesendet: ${item.line}`, item.logType);
    }
  } catch (err) {
    console.error(err);
    addLog("Senden fehlgeschlagen", "error");
  } finally {
    isWriting = false;
    if (writeQueue.length > 0) processQueue();
  }
}

function sendImmediateStop() {
  if (!isConnected || !bleRxChar) return;
  writeQueue = [];
  lastQueuedLine = "";
  enqueueLine("STOP", "warn");
}

function sendAuxCommand(name) { enqueueLine(`AUX ${name}`, "command"); }

function buildJoyLine(vx, vy, om) {
  // Textprotokoll: "JOY 0.123 -0.456 0.000"
  return `JOY ${vx.toFixed(3)} ${vy.toFixed(3)} ${om.toFixed(3)}`;
}

function maybeSendJoy(force = false) {
  if (!isConnected) return;
  const now = Date.now();

  const isMoving = Math.abs(joyX) > 0 || Math.abs(joyY) > 0 || Math.abs(omega) > 0;
  const changed =
    lastSentVx === null ||
    Math.abs(joyX - lastSentVx) > CHANGE_EPS ||
    Math.abs(joyY - lastSentVy) > CHANGE_EPS ||
    Math.abs(omega - lastSentOmega) > CHANGE_EPS;
  const heartbeatExpired = now - lastJoySentMs >= HEARTBEAT_INTERVAL_MS;

  // Beim Fahren IMMER im Schleifentakt senden -> grosser Abstand zum
  // 400-ms-Timeout der Firmware, keine Ruckler.
  if (force || changed || heartbeatExpired || isMoving) {
    enqueueLine(buildJoyLine(joyX, joyY, omega), "command");
    lastSentVx = joyX; lastSentVy = joyY; lastSentOmega = omega;
    lastJoySentMs = now;
  }
}

/* =====================================================================
   Joystick / Stopp
   ===================================================================== */
function resetJoystick() {
  joyX = 0; joyY = 0;
  joystickActive = false;
  joystickPointerId = null;
  if (joystickStick) { joystickStick.style.left = "50%"; joystickStick.style.top = "50%"; }
  updateReadout();
}

function stopRotation(silent = false) {
  omega = 0;
  if (activeRotateButton) activeRotateButton.classList.remove("active");
  activeRotateButton = null;
  activeRotatePointerId = null;
  updateReadout();
  if (!silent) maybeSendJoy(true);
}

function stopMotion(silent = false) {
  joyX = 0; joyY = 0; omega = 0;
  resetJoystick();
  stopRotation(true);
  updateReadout();
  if (!silent) maybeSendJoy(true);
}

function updateJoystickFromPointer(clientX, clientY) {
  if (!joystickBase || !joystickStick) return;

  const rect = joystickBase.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;

  let dx = clientX - cx;
  let dy = clientY - cy;

  const maxRadius = rect.width * 0.34;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist > maxRadius) { dx = (dx / dist) * maxRadius; dy = (dy / dist) * maxRadius; }

  // Browser-Y zeigt nach unten -> Minus, damit "oben" = +Y fuer den Roboter.
  joyX = deadband(clamp(dx / maxRadius, -1, 1));
  joyY = deadband(clamp(-dy / maxRadius, -1, 1));

  joystickStick.style.left = `calc(50% + ${dx}px)`;
  joystickStick.style.top = `calc(50% + ${dy}px)`;
  updateReadout();
}

function bindJoystick() {
  joystickBase.addEventListener("pointerdown", (ev) => {
    if (!isConnected) { addLog("Bitte zuerst verbinden", "warn"); return; }
    ev.preventDefault();
    joystickPointerId = ev.pointerId;
    joystickActive = true;
    if (joystickBase.setPointerCapture) joystickBase.setPointerCapture(ev.pointerId);
    updateJoystickFromPointer(ev.clientX, ev.clientY);
    maybeSendJoy(true);
  });

  joystickBase.addEventListener("pointermove", (ev) => {
    if (!joystickActive || ev.pointerId !== joystickPointerId) return;
    ev.preventDefault();
    updateJoystickFromPointer(ev.clientX, ev.clientY);
  });

  const endJoystick = (ev) => {
    if (!joystickActive || ev.pointerId !== joystickPointerId) return;
    ev.preventDefault();
    resetJoystick();
    maybeSendJoy(true);
  };

  joystickBase.addEventListener("pointerup", endJoystick);
  joystickBase.addEventListener("pointercancel", endJoystick);
  joystickBase.addEventListener("lostpointercapture", () => {
    if (!joystickActive) return;
    resetJoystick();
    maybeSendJoy(true);
  });
}

function bindRotateButtons() {
  rotateButtons.forEach((btn) => {
    const value = parseFloat(btn.dataset.rotate || "0");

    btn.addEventListener("pointerdown", (ev) => {
      if (!isConnected) { addLog("Bitte zuerst verbinden", "warn"); return; }
      ev.preventDefault();
      if (btn.setPointerCapture) btn.setPointerCapture(ev.pointerId);
      stopRotation(true);
      activeRotateButton = btn;
      activeRotatePointerId = ev.pointerId;
      omega = value;
      btn.classList.add("active");
      updateReadout();
      maybeSendJoy(true);
    });

    const end = (ev) => {
      if (activeRotatePointerId !== null && ev.pointerId !== activeRotatePointerId) return;
      ev.preventDefault();
      stopRotation(false);
    };
    btn.addEventListener("pointerup", end);
    btn.addEventListener("pointercancel", end);
    btn.addEventListener("lostpointercapture", () => {
      if (activeRotateButton === btn) stopRotation(false);
    });
    btn.addEventListener("contextmenu", (ev) => ev.preventDefault());
  });
}

/* =====================================================================
   Werkzeug-Tasten (Spindel/Greifer) - gedrueckt halten wiederholt den
   Befehl, damit der ESP32 ihn ueber sein Timeout aktiv haelt.
   ===================================================================== */
function startAuxHold(name, btn, pointerId) {
  if (!isConnected) { addLog("Bitte zuerst verbinden", "warn"); return; }
  stopAuxHold(false); // evtl. anderes Werkzeug sauber beenden

  activeAux = name;
  activeAuxButton = btn;
  activeAuxPointerId = pointerId;
  btn.classList.add("active");
  setAuxState(name);

  sendAuxCommand(name);
  auxTimer = setInterval(() => { if (activeAux) sendAuxCommand(activeAux); }, AUX_REPEAT_MS);
}

function stopAuxHold(noStop = false) {
  if (auxTimer) { clearInterval(auxTimer); auxTimer = null; }
  if (activeAux && !noStop && isConnected) sendAuxCommand("STOP");

  activeAux = null;
  activeAuxButton = null;
  activeAuxPointerId = null;
  auxButtons.forEach((b) => b.classList.remove("active"));
  setAuxState("Bereit");
}

function bindAuxButtons() {
  auxButtons.forEach((btn) => {
    const name = btn.dataset.aux;
    if (!name) return;

    btn.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      if (btn.setPointerCapture) btn.setPointerCapture(ev.pointerId);
      startAuxHold(name, btn, ev.pointerId);
    });

    const end = (ev) => {
      if (activeAuxPointerId !== null && ev.pointerId !== activeAuxPointerId) return;
      ev.preventDefault();
      stopAuxHold(false);
    };
    btn.addEventListener("pointerup", end);
    btn.addEventListener("pointercancel", end);
    btn.addEventListener("lostpointercapture", () => {
      if (activeAuxButton === btn) stopAuxHold(false);
    });
    btn.addEventListener("contextmenu", (ev) => ev.preventDefault());
  });
}

/* =====================================================================
   Sicherheit: bei Tab-Wechsel/Fokusverlust alles stoppen
   ===================================================================== */
function installSafetyHandlers() {
  window.addEventListener("blur", () => { stopAuxHold(false); stopMotion(false); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { stopAuxHold(false); stopMotion(false); }
  });
}

function initLoop() {
  setInterval(() => maybeSendJoy(false), SEND_INTERVAL_MS);
}

/* =====================================================================
   Start
   ===================================================================== */
document.addEventListener("DOMContentLoaded", () => {
  connectBtn = document.getElementById("connectBtn");
  emergencyBtn = document.getElementById("emergencyBtn");
  logDiv = document.getElementById("log");

  driveStateLabel = document.getElementById("driveStateLabel");
  auxStateLabel = document.getElementById("auxStateLabel");
  bleStateLabel = document.getElementById("bleStateLabel");
  connectionBadge = document.getElementById("connectionBadge");
  connectionText = document.getElementById("connectionText");

  joystickBase = document.getElementById("joystickBase");
  joystickStick = document.getElementById("joystickStick");
  vxLabel = document.getElementById("vxLabel");
  vyLabel = document.getElementById("vyLabel");
  omegaLabel = document.getElementById("omegaLabel");

  rotateButtons = Array.from(document.querySelectorAll(".rotate-btn"));
  auxButtons = Array.from(document.querySelectorAll(".aux-btn"));

  updateConnectionUI("disconnected");
  updateControlsEnabled();
  updateReadout();
  setAuxState("Bereit");
  addLog("App bereit", "success");

  connectBtn.addEventListener("click", connectToESP32);

  emergencyBtn.addEventListener("click", () => {
    if (!isConnected) { addLog("Nicht verbunden", "warn"); return; }
    stopAuxHold(true);
    stopMotion(true);
    sendImmediateStop();
    addLog("STOP gesendet", "error");
    setAuxState("Bereit");
    updateReadout();
  });

  bindJoystick();
  bindRotateButtons();
  bindAuxButtons();
  installSafetyHandlers();
  initLoop();
});
