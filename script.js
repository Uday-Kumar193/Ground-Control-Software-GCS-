import * as THREE from 'three';

// ---------- GLOBAL STATE ----------
let telemetryInterval = null;
let telemetryLog = [];          // full log for CSV/JSON
let recordedSession = [];       // for playback
let packetCounter = 0;
let audioEnabled = true;
let lastErrorCode = "0000";
let telemetryRunning = true;

// configurable thresholds
let descentSafeMin = 8.0, descentSafeMax = 10.0;

// Telemetry state (simulated)
let state = {
  alt: 520.0, temp: 22.5, pressure: 1010.2, descentRate: 9.2, batteryVoltage: 8.45,
  gpsLat: 28.6139, gpsLon: 77.2090, gpsAvailable: true, payloadSeparated: false,
  emergencyParachuteActive: false, roll: 0.5, pitch: 1.2, yaw: 10.3,
  payloadTemp: 21.8, payloadVoltage: 5.02, rssi: -45
};

// Chart, map, Three.js, horizon globals
let altChart, pressChart, tempChart, descentChart, battChart;
let map, marker, polyline, pathPoints = [];
let cubeGroup, scene, camera, renderer;
let horizonCtx;

// Helper: add event to log panel
function addEvent(msg, type = "info") {
  const logDiv = document.getElementById('eventLog');
  const time = new Date().toLocaleTimeString();
  const entry = document.createElement('div');
  entry.className = 'event-entry';
  entry.innerHTML = `[${time}] ${msg}`;
  logDiv.prepend(entry);
  if (logDiv.children.length > 30) logDiv.removeChild(logDiv.lastChild);
  console.log(`[${type}] ${msg}`);
}

// UI Telemetry updates
function updateTelemetryUI() {
  document.getElementById('cont_alt').innerText = state.alt.toFixed(1);
  document.getElementById('cont_temp').innerText = state.temp.toFixed(1);
  document.getElementById('cont_press').innerText = state.pressure.toFixed(1);
  document.getElementById('cont_descent').innerText = state.descentRate.toFixed(2);
  document.getElementById('cont_batt').innerText = state.batteryVoltage.toFixed(2);
  document.getElementById('cont_rpy').innerText = `${state.roll.toFixed(0)}/${state.pitch.toFixed(0)}/${state.yaw.toFixed(0)}`;
  document.getElementById('pay_sep').innerHTML = state.payloadSeparated ? '<span style="color:#2ecc71">✓ SEPARATED</span>' : '<span>⛔ NOT</span>';
  document.getElementById('pay_chute').innerHTML = state.emergencyParachuteActive ? '<span style="color:#e74c3c">🚨 DEPLOYED</span>' : 'INACTIVE';
  document.getElementById('pay_temp').innerText = state.payloadTemp.toFixed(1);
  document.getElementById('pay_volt').innerText = state.payloadVoltage.toFixed(2);
  document.getElementById('pay_gps').innerHTML = state.gpsAvailable ? '🟢 LOCKED' : '🔴 LOST';
  document.getElementById('rssi_val').innerText = Math.floor(state.rssi);
  document.getElementById('lastPacketTime').innerText = new Date().toLocaleTimeString();
  document.getElementById('packetCount').innerText = packetCounter;
}

// Compute 4-digit error code based on thresholds
function computeErrorCode() {
  let d1 = (state.descentRate < descentSafeMin || state.descentRate > descentSafeMax) ? 1 : 0;
  let d2 = (!state.gpsAvailable) ? 1 : 0;
  let d3 = (!state.payloadSeparated) ? 1 : 0;
  let d4 = (state.emergencyParachuteActive) ? 1 : 0;
  return `${d1}${d2}${d3}${d4}`;
}

function updateErrorCodeUI() {
  let code = computeErrorCode();
  let d1 = code[0], d2 = code[1], d3 = code[2], d4 = code[3];
  document.getElementById('digit1').innerText = d1;
  document.getElementById('digit2').innerText = d2;
  document.getElementById('digit3').innerText = d3;
  document.getElementById('digit4').innerText = d4;
  [d1, d2, d3, d4].forEach((val, idx) => {
    const el = document.getElementById(`digit${idx + 1}`);
    if (val === '1') { el.classList.remove('digit-ok'); el.classList.add('digit-error'); }
    else { el.classList.remove('digit-error'); el.classList.add('digit-ok'); }
  });
  let errors = [d1, d2, d3, d4].filter(x => x === '1').length;
  let health = 100 - errors * 25;
  health = Math.max(0, health);
  document.getElementById('healthPercent').innerText = health;
  
  // Audio alert on new error
  if (audioEnabled && code !== "0000" && code !== lastErrorCode) {
    try {
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.frequency.value = 880;
      gain.gain.value = 0.15;
      osc.start();
      gain.gain.exponentialRampToValueAtTime(0.00001, audioCtx.currentTime + 0.6);
    } catch (e) { console.warn("WebAudio error", e); }
    addEvent(`⚠️ ERROR CODE ${code} active!`, "alert");
  }
  lastErrorCode = code;
  document.getElementById('cmdExecStatus').innerHTML = `⚠️ ERROR: ${code} | Health ${health}%`;
}

// Mission phase detection
function updateMissionPhase() {
  let phase = "🛸 PRE-LAUNCH";
  if (state.alt > 300) phase = "🚀 ASCENT";
  if (state.alt < 300 && state.alt > 20 && state.descentRate > 2) phase = "🪂 DESCENT";
  if (state.alt <= 20) phase = "🏁 LANDED";
  if (state.emergencyParachuteActive) phase = "🚨 EMERGENCY";
  document.getElementById("missionPhase").innerHTML = phase;
}

// Map & trajectory
function updateMapTrajectory() {
  if (!map) return;
  const pos = [state.gpsLat, state.gpsLon];
  if (marker) marker.setLatLng(pos);
  else marker = L.marker(pos).addTo(map);
  pathPoints.push(pos);
  if (polyline) map.removeLayer(polyline);
  polyline = L.polyline(pathPoints, { color: '#2dd4bf', weight: 3 }).addTo(map);
  map.setView(pos, 14);
}

// 3D orientation update
function updateOrientation3D() {
  if (cubeGroup) {
    cubeGroup.rotation.order = 'XYZ';
    cubeGroup.rotation.x = state.pitch * Math.PI / 180;
    cubeGroup.rotation.y = state.yaw * Math.PI / 180;
    cubeGroup.rotation.z = state.roll * Math.PI / 180;
  }
}

// Artificial horizon 2D canvas
function updateHorizon() {
  const canvas = document.getElementById('horizonCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w; canvas.height = h;
  const pitchRad = state.pitch * Math.PI / 180;
  const rollRad = state.roll * Math.PI / 180;
  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.translate(w / 2, h / 2);
  ctx.rotate(rollRad);
  const horizonY = -Math.sin(pitchRad) * (h / 2);
  ctx.fillStyle = '#1e88e5';
  ctx.fillRect(-w / 2, -h / 2, w, h / 2 + horizonY);
  ctx.fillStyle = '#6d4c41';
  ctx.fillRect(-w / 2, -h / 2 + horizonY, w, h / 2 - horizonY);
  ctx.strokeStyle = 'white';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-w / 2, horizonY);
  ctx.lineTo(w / 2, horizonY);
  ctx.stroke();
  ctx.fillStyle = 'white';
  ctx.font = "bold 12px monospace";
  ctx.fillText(`P:${state.pitch.toFixed(0)}° R:${state.roll.toFixed(0)}°`, -40, -h / 2 + 18);
  ctx.restore();
}

// Charts update
function updateCharts(timestampLabel, alt, press, temp, descent, batt) {
  const maxPts = 40;
  function push(chart, val) {
    chart.data.labels.push(timestampLabel);
    chart.data.datasets[0].data.push(val);
    if (chart.data.labels.length > maxPts) {
      chart.data.labels.shift();
      chart.data.datasets[0].data.shift();
    }
    chart.update('none');
  }
  push(altChart, alt);
  push(pressChart, press);
  push(tempChart, temp);
  push(descentChart, descent);
  push(battChart, batt);
}

// Generate dummy telemetry (simulates CanSat)
function generateTelemetryPacket() {
  if (state.alt > 0) state.alt -= Math.max(0.2, state.descentRate * 0.09);
  else state.alt = 0;
  state.temp = 22 - (520 - state.alt) * 0.007 + (Math.random() - 0.5) * 0.5;
  state.pressure = 1013.2 - state.alt * 0.11 + (Math.random() - 0.5) * 1;
  state.descentRate += (Math.random() - 0.5) * 0.2;
  state.descentRate = Math.min(14, Math.max(4, state.descentRate));
  state.batteryVoltage = 8.4 - (Math.random() * 0.07);
  if (state.gpsAvailable) {
    state.gpsLat += (Math.random() - 0.5) * 0.0006;
    state.gpsLon += (Math.random() - 0.5) * 0.0006;
  }
  state.roll += (Math.random() - 0.5) * 3.5;
  state.pitch += (Math.random() - 0.5) * 2.5;
  state.yaw += (Math.random() - 0.5) * 4;
  state.roll = Math.min(40, Math.max(-40, state.roll));
  state.pitch = Math.min(35, Math.max(-35, state.pitch));
  state.payloadTemp = state.temp + (Math.random() - 0.5);
  state.payloadVoltage = 5.0 + Math.random() * 0.12;
  state.rssi = -35 + Math.random() * 20 - (state.alt > 300 ? 10 : 0);
  if (Math.random() < 0.008) state.gpsAvailable = !state.gpsAvailable;
  // Auto-separation when altitude < 150 and not yet separated
  if (!state.payloadSeparated && state.alt < 150 && state.alt > 30) {
    state.payloadSeparated = true;
    addEvent("🔄 Auto-separation triggered at low altitude", "cmd");
  }
  return { ...state };
}

// Main telemetry loop
function processTelemetry() {
  if (!telemetryRunning) return;
  const pkt = generateTelemetryPacket();
  Object.assign(state, pkt);
  updateTelemetryUI();
  updateErrorCodeUI();
  updateMapTrajectory();
  updateOrientation3D();
  updateHorizon();
  updateMissionPhase();
  const timeLabel = new Date().toLocaleTimeString().slice(0, 8);
  updateCharts(timeLabel, state.alt, state.pressure, state.temp, state.descentRate, state.batteryVoltage);
  const logEntry = { timestamp: new Date().toISOString(), ...state };
  telemetryLog.push(logEntry);
  if (recordedSession.length < 5000) recordedSession.push(logEntry);
  packetCounter++;
}

// Control functions
function startTM() { telemetryRunning = true; if (telemetryInterval) clearInterval(telemetryInterval); telemetryInterval = setInterval(processTelemetry, 450); addEvent("▶️ Telemetry streaming started", "info"); }
function stopTM() { telemetryRunning = false; if (telemetryInterval) clearInterval(telemetryInterval); telemetryInterval = null; addEvent("⏹️ Telemetry stopped", "info"); }

function exportCSV() {
  if (telemetryLog.length === 0) { addEvent("No data to export", "alert"); return; }
  let headers = Object.keys(telemetryLog[0]).join(',');
  let rows = telemetryLog.map(row => Object.values(row).map(v => JSON.stringify(v)).join(','));
  const blob = new Blob([headers + "\n" + rows.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `cansat_${Date.now()}.csv`;
  a.click();
  addEvent("CSV exported", "info");
}

function exportJSON() {
  const blob = new Blob([JSON.stringify(telemetryLog, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `cansat_log.json`;
  a.click();
  addEvent("JSON exported", "info");
}

function exportGraph() {
  const canvas = document.getElementById('altitudeChart');
  const link = document.createElement('a');
  link.download = `graph_altitude.png`;
  link.href = canvas.toDataURL();
  link.click();
  addEvent("Graph snapshot saved", "info");
}

function syncTime() {
  document.getElementById('timeSyncDisplay').innerHTML = `🕒 ${new Date().toUTCString()}`;
  addEvent("Time synced with PC", "info");
}

function resetSystem() {
  stopTM();
  telemetryLog = [];
  packetCounter = 0;
  state = {
    alt: 520.0, temp: 22.5, pressure: 1010.2, descentRate: 9.2, batteryVoltage: 8.45,
    gpsLat: 28.6139, gpsLon: 77.2090, gpsAvailable: true, payloadSeparated: false,
    emergencyParachuteActive: false, roll: 0.5, pitch: 1.2, yaw: 10.3,
    payloadTemp: 21.8, payloadVoltage: 5.02, rssi: -45
  };
  pathPoints = [];
  if (map && polyline) map.removeLayer(polyline);
  polyline = L.polyline([], { color: '#2dd4bf' }).addTo(map);
  if (marker) marker.setLatLng([state.gpsLat, state.gpsLon]);
  [altChart, pressChart, tempChart, descentChart, battChart].forEach(ch => {
    ch.data.labels = [];
    ch.data.datasets[0].data = [];
    ch.update();
  });
  updateTelemetryUI();
  updateErrorCodeUI();
  updateMapTrajectory();
  updateOrientation3D();
  updateHorizon();
  addEvent("🔄 Full system reset", "info");
  startTM();
}

function recordSession() {
  recordedSession = [];
  addEvent("💾 Recording started (new session)", "info");
}

function playbackLast() {
  if (recordedSession.length === 0) { addEvent("No recorded session", "alert"); return; }
  stopTM();
  addEvent(`📼 Playing back ${recordedSession.length} packets`, "info");
  let idx = 0;
  const interval = setInterval(() => {
    if (idx >= recordedSession.length) {
      clearInterval(interval);
      startTM();
      addEvent("Playback finished", "info");
      return;
    }
    Object.assign(state, recordedSession[idx]);
    updateTelemetryUI();
    updateErrorCodeUI();
    updateMapTrajectory();
    updateOrientation3D();
    updateHorizon();
    idx++;
  }, 100);
}

// Mission Commands
function manualSep() {
  if (!state.payloadSeparated) {
    state.payloadSeparated = true;
    addEvent("⚡ Manual Separation executed", "cmd");
    updateErrorCodeUI();
  } else addEvent("Already separated", "info");
}
function emergencyPara() {
  state.emergencyParachuteActive = true;
  addEvent("🪂 EMERGENCY PARACHUTE DEPLOYED", "cmd");
  updateErrorCodeUI();
}
function redundantAct() {
  if (!state.payloadSeparated) state.payloadSeparated = true;
  state.emergencyParachuteActive = true;
  addEvent("🔄 Redundant activation (Separation + Chute)", "cmd");
  updateErrorCodeUI();
}

// WebSerial (experimental)
async function connectSerial() {
  if ("serial" in navigator) {
    try {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 9600 });
      addEvent("🔌 WebSerial connected - ready for hardware telemetry", "info");
    } catch (e) {
      addEvent("Serial failed: " + e.message, "alert");
    }
  } else {
    addEvent("WebSerial not supported in this browser", "alert");
  }
}

function toggleAudio() {
  audioEnabled = !audioEnabled;
  document.getElementById('btnAlertToggle').innerText = audioEnabled ? "🔔 AUDIO ON" : "🔕 AUDIO OFF";
  addEvent(`Audio alerts ${audioEnabled ? "enabled" : "disabled"}`, "info");
}

function updateThresholds() {
  descentSafeMin = parseFloat(document.getElementById('descentMin').value);
  descentSafeMax = parseFloat(document.getElementById('descentMax').value);
  document.getElementById('minVal').innerText = descentSafeMin;
  document.getElementById('maxVal').innerText = descentSafeMax;
  updateErrorCodeUI();
  addEvent(`Descent safe range updated: ${descentSafeMin}-${descentSafeMax} m/s`, "info");
}

// Video handlers
let videoStream = null;
function startVideo() {
  navigator.mediaDevices.getUserMedia({ video: true })
    .then(stream => {
      videoStream = stream;
      document.getElementById('liveVideo').srcObject = stream;
      addEvent("Video stream active", "info");
    })
    .catch(e => addEvent("Camera error: " + e.message, "alert"));
}
function stopVideo() {
  if (videoStream) {
    videoStream.getTracks().forEach(track => track.stop());
    videoStream = null;
  }
  document.getElementById('liveVideo').srcObject = null;
  addEvent("Video off", "info");
}

// Map initialization
function initMap() {
  map = L.map('map').setView([28.6139, 77.2090], 14);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  marker = L.marker([28.6139, 77.2090]).addTo(map);
  polyline = L.polyline([], { color: '#2dd4bf', weight: 3 }).addTo(map);
  pathPoints = [];
}

// Three.js 3D initialization
function initThree() {
  const canvas = document.getElementById('orientationCanvas');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x010a12);
  camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 1000);
  camera.position.set(2, 2, 3);
  camera.lookAt(0, 0, 0);
  renderer = new THREE.WebGLRenderer({ canvas });
  renderer.setSize(w, h);
  const geometry = new THREE.BoxGeometry(0.9, 0.9, 0.9);
  const material = new THREE.MeshStandardMaterial({ color: 0x2dd4bf });
  const cube = new THREE.Mesh(geometry, material);
  const edges = new THREE.EdgesGeometry(geometry);
  const wire = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffffff }));
  cube.add(wire);
  cubeGroup = new THREE.Group();
  cubeGroup.add(cube);
  cubeGroup.add(new THREE.AxesHelper(1.2));
  scene.add(cubeGroup);
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.position.set(1, 2, 1);
  scene.add(light);
  scene.add(new THREE.AmbientLight(0x404060));
  function animate() {
    requestAnimationFrame(animate);
    renderer.render(scene, camera);
  }
  animate();
  window.addEventListener('resize', () => {
    const newW = document.getElementById('orientationCanvas').clientWidth;
    const newH = document.getElementById('orientationCanvas').clientHeight;
    renderer.setSize(newW, newH);
    camera.aspect = newW / newH;
    camera.updateProjectionMatrix();
  });
}

// Chart initialization
function initCharts() {
  const opts = { responsive: true, maintainAspectRatio: true, animation: false, scales: { y: { beginAtZero: false } } };
  altChart = new Chart(document.getElementById('altitudeChart'), { type: 'line', data: { labels: [], datasets: [{ label: 'Alt (m)', borderColor: '#2dd4bf', data: [] }] }, options: opts });
  pressChart = new Chart(document.getElementById('pressureChart'), { type: 'line', data: { labels: [], datasets: [{ label: 'Press (hPa)', borderColor: '#f59e0b', data: [] }] }, options: opts });
  tempChart = new Chart(document.getElementById('tempChart'), { type: 'line', data: { labels: [], datasets: [{ label: 'Temp (°C)', borderColor: '#ef4444', data: [] }] }, options: opts });
  descentChart = new Chart(document.getElementById('descentChart'), { type: 'line', data: { labels: [], datasets: [{ label: 'Descent (m/s)', borderColor: '#a78bfa', data: [] }] }, options: opts });
  battChart = new Chart(document.getElementById('batteryChart'), { type: 'line', data: { labels: [], datasets: [{ label: 'Battery (V)', borderColor: '#34d399', data: [] }] }, options: opts });
}

// Bind all event listeners
function bindEvents() {
  document.getElementById('btnStart').addEventListener('click', startTM);
  document.getElementById('btnStop').addEventListener('click', stopTM);
  document.getElementById('btnExportCSV').addEventListener('click', exportCSV);
  document.getElementById('btnExportJSON').addEventListener('click', exportJSON);
  document.getElementById('btnExportGraph').addEventListener('click', exportGraph);
  document.getElementById('btnSyncTime').addEventListener('click', syncTime);
  document.getElementById('btnResetPacket').addEventListener('click', resetSystem);
  document.getElementById('btnRecord').addEventListener('click', recordSession);
  document.getElementById('btnPlayback').addEventListener('click', playbackLast);
  document.getElementById('btnSerialConnect').addEventListener('click', connectSerial);
  document.getElementById('cmdSeparate').addEventListener('click', manualSep);
  document.getElementById('cmdParachute').addEventListener('click', emergencyPara);
  document.getElementById('cmdRedundant').addEventListener('click', redundantAct);
  document.getElementById('startCam').addEventListener('click', startVideo);
  document.getElementById('stopCam').addEventListener('click', stopVideo);
  document.getElementById('btnAlertToggle').addEventListener('click', toggleAudio);
  document.getElementById('descentMin').addEventListener('input', updateThresholds);
  document.getElementById('descentMax').addEventListener('input', updateThresholds);
}

// Initialization entry point
window.onload = () => {
  initCharts();
  initMap();
  initThree();
  bindEvents();
  updateTelemetryUI();
  updateErrorCodeUI();
  updateHorizon();
  startTM();
  addEvent("🛰️ Advanced GCS ready - All systems nominal", "success");
};