// =========================================
// 1. KONFIGURASI & REGISTRASI PWA
// =========================================
const MODEL_URL = 'https://justadudewhohacks.github.io/face-api.js/models';
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwuT9M10_LdHxmJ_3sxKy719NGw2cWW-7mwIm5ewZWtug-v1e2AyackI_vrUX0zfuJt9A/exec';
const DB_NAME = 'AbsenWajahDB';
const DB_VERSION = 1;
const STORE_SISWA = 'siswa';
const STORAGE_ABSEN_KEY = 'absen_wajah_rekap_v2';
const AUTO_SEND_DELAY_MS = 10 * 60 * 1000; // 10 menit

let db = null;
let modelLoaded = false;
let stream = null;
let scanInterval = null;
let faceMatcher = null;
let cooldownMap = {};
let lastUnknownNotif = 0;
let targetNisnForPhoto = null;

// Timer Auto-Kirim 10 Menit
let autoSendInterval = null;
let autoSendTargetTime = null;
let isSendingSheets = false;

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.log('SW gagal:', err);
    });
  });
}

// =========================================
// 2. INDEXEDDB (DATA MASTER & WAJAH)
// =========================================
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(STORE_SISWA)) {
        database.createObjectStore(STORE_SISWA, { keyPath: 'nisn' });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

function getAllSiswa() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SISWA, 'readonly');
    const store = tx.objectStore(STORE_SISWA);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function saveSiswa(siswa) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SISWA, 'readwrite');
    const store = tx.objectStore(STORE_SISWA);
    const req = store.put(siswa);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function deleteSiswa(nisn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SISWA, 'readwrite');
    const store = tx.objectStore(STORE_SISWA);
    const req = store.delete(nisn);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// =========================================
// 3. LOCALSTORAGE, HELPER & SPEECH NATURAL
// =========================================
function getTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function getKegiatanAktif() {
  return document.getElementById('selectKegiatan').value;
}

function getKelasHomeAktif() {
  return (document.getElementById('selectKelasHome').value || '').trim().toUpperCase();
}

function isKegiatanShalat(kegiatan) {
  return kegiatan === 'SHALAT DZUHUR' || kegiatan === 'SHALAT ASHAR';
}

function isNonMuslim(siswa) {
  const agama = String(siswa.agama || '').trim().toUpperCase();
  return agama !== '' && agama !== 'ISLAM';
}

function getStatusListForKegiatan(kegiatan) {
  const list = ['Hadir', 'Sakit', 'Izin', 'Alpa'];
  if (kegiatan === 'PIKET HARIAN') {
    list.push('Terlambat');
  }
  if (isKegiatanShalat(kegiatan)) {
    list.push('Haid', 'Tidak shalat');
  }
  return list;
}

function getAllAbsenData() {
  const raw = localStorage.getItem(STORAGE_ABSEN_KEY);
  return raw ? JSON.parse(raw) : {};
}

function getAbsenHariIni() {
  const all = getAllAbsenData();
  return all[getTodayKey()] || [];
}

function saveAbsenHariIni(list) {
  const all = getAllAbsenData();
  all[getTodayKey()] = list;
  localStorage.setItem(STORAGE_ABSEN_KEY, JSON.stringify(all));
}

function setStatus(text, isWarn = false) {
  const el = document.getElementById('statusBar');
  el.textContent = text;
  if (isWarn) {
    el.classList.add('status-warn');
  } else {
    el.classList.remove('status-warn');
  }
}

function formatNamaSpeech(nama) {
  return String(nama || '')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function speak(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();

  const naturalText = text.toLowerCase();
  const utter = new SpeechSynthesisUtterance(naturalText);
  utter.lang = 'id-ID';
  utter.rate = 1.0;
  utter.pitch = 1.0;

  const voices = window.speechSynthesis.getVoices();
  const idVoice = voices.find((v) => v.lang.toLowerCase().includes('id'));
  if (idVoice) utter.voice = idVoice;

  window.speechSynthesis.speak(utter);
}

function catatAbsen(siswa, status = 'HADIR', kegiatanOverride = null, allowUpdate = false, silent = false) {
  const kegiatan = kegiatanOverride || getKegiatanAktif();

  if (isKegiatanShalat(kegiatan) && isNonMuslim(siswa)) {
    if (!silent) {
      setStatus(`${siswa.nama} (Non-Muslim) tidak wajib ${kegiatan}.`);
    }
    return false;
  }

  const statusUpper = status.toUpperCase();
  const list = getAbsenHariIni();
  const now = new Date();
  const jam = now.toLocaleTimeString('id-ID', { hour12: false });

  const idxAda = list.findIndex((item) => item.nisn === siswa.nisn && item.kegiatan === kegiatan);
  if (idxAda !== -1) {
    if (allowUpdate) {
      if (list[idxAda].status !== statusUpper) {
        list[idxAda].status = statusUpper;
        list[idxAda].jam = jam;
        saveAbsenHariIni(list);
        updateCounters();
        return true;
      }
      return false;
    }
    if (!silent) {
      const namaNatural = formatNamaSpeech(siswa.nama);
      setStatus(`${siswa.nama} sudah tercatat ${list[idxAda].status} (${list[idxAda].jam})`);
      speak(`${namaNatural}, sudah absen.`);
    }
    return false;
  }

  const record = {
    tanggal: getTodayKey(),
    jam,
    nisn: siswa.nisn,
    nama: siswa.nama,
    kelas: siswa.kelas,
    kegiatan,
    status: statusUpper
  };

  list.push(record);
  saveAbsenHariIni(list);
  updateCounters();

  if (!silent) {
    const namaNatural = formatNamaSpeech(siswa.nama);
    setStatus(`${statusUpper}: ${siswa.nama} (${siswa.kelas}) - ${kegiatan}`);
    speak(`Terima kasih ${namaNatural}, ${status.toLowerCase()}.`);
  }
  return true;
}

// =========================================
// 3B. KIRIM KE GOOGLE SHEETS & AUTO-KIRIM 10 MENIT
// =========================================
function stopAutoSendTimer() {
  if (autoSendInterval) {
    clearInterval(autoSendInterval);
    autoSendInterval = null;
  }
  autoSendTargetTime = null;
  const badge = document.getElementById('countdownTimer');
  if (badge) badge.classList.add('hidden');
}

function updateAutoSendUI() {
  if (!autoSendTargetTime) return;
  const badge = document.getElementById('countdownTimer');
  if (!badge) return;

  const sisaMs = autoSendTargetTime - Date.now();
  if (sisaMs <= 0) {
    stopAutoSendTimer();
    kirimKeSheets(true);
    return;
  }

  const totalDetik = Math.ceil(sisaMs / 1000);
  const menit = String(Math.floor(totalDetik / 60)).padStart(2, '0');
  const detik = String(totalDetik % 60).padStart(2, '0');
  badge.textContent = `Auto-kirim: ${menit}:${detik}`;
  badge.classList.remove('hidden');
}

function startAutoSendTimer() {
  stopAutoSendTimer();
  const list = getAbsenHariIni();
  if (list.length === 0) return;

  autoSendTargetTime = Date.now() + AUTO_SEND_DELAY_MS;
  updateAutoSendUI();
  autoSendInterval = setInterval(updateAutoSendUI, 1000);
}

async function kirimKeSheets(isAuto = false) {
  if (isSendingSheets) return;
  const list = getAbsenHariIni();

  if (list.length === 0) {
    if (!isAuto) alert('Belum ada data absen hari ini untuk dikirim.');
    return;
  }

  if (!isAuto) {
    if (!confirm(`Kirim ${list.length} data absen hari ini ke Google Sheets (HASIL ABSEN)?\n\nData yang sudah ada tidak akan ganda.`)) {
      return;
    }
  }

  stopAutoSendTimer();
  isSendingSheets = true;

  const btn = document.getElementById('btnKirimSheets');
  const textAsli = btn ? btn.textContent : 'KIRIM';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'MENGIRIM...';
  }
  setStatus(isAuto ? 'Auto-kirim: mengirim hasil absen ke Sheets...' : 'Mengirim hasil absen ke Sheets...');

  // Urutkan otomatis berdasarkan waktu/jam asli (dari awal ke akhir)
  const sortedList = [...list].sort((a, b) => {
    const waktuA = `${a.tanggal || ''} ${String(a.jam || '').replace(/\./g, ':')}`;
    const waktuB = `${b.tanggal || ''} ${String(b.jam || '').replace(/\./g, ':')}`;
    return waktuA.localeCompare(waktuB);
  });

  const perKegiatan = {};
  sortedList.forEach((a) => {
    const keg = a.kegiatan || 'PIKET HARIAN';
    if (!perKegiatan[keg]) perKegiatan[keg] = [];
    perKegiatan[keg].push({
      nisn: String(a.nisn).trim(),
      keterangan: String(a.status || 'HADIR').toUpperCase(),
      jam: String(a.jam || '').trim()
    });
  });

  try {
    const laporan = [];
    for (const keg of Object.keys(perKegiatan)) {
      const res = await fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'simpanAbsenMassal',
          payload: {
            kegiatan: keg,
            items: perKegiatan[keg]
          }
        })
      });
      const result = await res.json();
      laporan.push(`${keg}: ${result.message || result.status}`);
    }
    setStatus('Hasil absen berhasil dikirim ke Google Sheets ✓');
    if (!isAuto) {
      alert('Selesai dikirim ke Google Sheets!\n\n' + laporan.join('\n'));
    }
  } catch (err) {
    setStatus('Gagal kirim ke Sheets (cek koneksi internet).', true);
    if (!isAuto) {
      alert('Gagal mengirim ke Sheets. Pastikan ada koneksi internet.\nDetail: ' + err.message);
    }
  } finally {
    isSendingSheets = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = textAsli;
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && autoSendTargetTime) {
    updateAutoSendUI();
  }
});

// =========================================
// 4. LOAD MODEL FACE-API.JS
// =========================================
async function loadModels() {
  const statusEl = document.getElementById('statusModel');
  try {
    statusEl.textContent = 'Memuat model AI...';
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
    ]);
    modelLoaded = true;
    statusEl.textContent = 'Model AI Siap ✓';
    await rebuildFaceMatcher();
  } catch (err) {
    statusEl.textContent = 'Gagal muat model (cek internet)';
    console.error(err);
  }
}

async function rebuildFaceMatcher() {
  const siswaList = await getAllSiswa();
  const labeled = [];

  for (const s of siswaList) {
    if (s.descriptor && s.descriptor.length === 128) {
      const floatDesc = new Float32Array(s.descriptor);
      labeled.push(new faceapi.LabeledFaceDescriptors(s.nisn, [floatDesc]));
    }
  }

  faceMatcher = labeled.length > 0 ? new faceapi.FaceMatcher(labeled, 0.55) : null;
}

// =========================================
// 5. KAMERA, START & STOP SCANNING
// =========================================
async function loadCameraList() {
  const select = document.getElementById('cameraSelect');
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter((d) => d.kind === 'videoinput');
    select.innerHTML = '';

    if (videoDevices.length === 0) {
      select.innerHTML = '<option value="user">Kamera Depan</option><option value="environment">Kamera Belakang</option>';
      return;
    }

    videoDevices.forEach((device, idx) => {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label || `camera ${idx + 1}`;
      select.appendChild(option);
    });
  } catch (err) {
    select.innerHTML = '<option value="user">Kamera Depan</option><option value="environment">Kamera Belakang</option>';
  }
}

async function startCamera() {
  if (!modelLoaded) {
    alert('Model AI masih dimuat, tunggu sebentar ya.');
    return;
  }

  stopAutoSendTimer();
  stopCamera(false);

  const selectVal = document.getElementById('cameraSelect').value;
  const constraints = { video: true, audio: false };

  if (selectVal === 'user' || selectVal === 'environment') {
    constraints.video = { facingMode: selectVal };
  } else if (selectVal) {
    constraints.video = { deviceId: { exact: selectVal } };
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
    const video = document.getElementById('video');
    video.srcObject = stream;

    document.getElementById('cameraPlaceholder').classList.add('hidden');
    document.getElementById('cameraContainer').classList.remove('hidden');
    document.getElementById('btnStartScan').classList.add('hidden');
    document.getElementById('btnStopScan').classList.remove('hidden');
    setStatus(`Scanning wajah (${getKegiatanAktif()})...`);

    video.onloadedmetadata = () => {
      video.play();
      loadCameraList();
      startScanning();
    };
  } catch (err) {
    alert('Tidak bisa mengakses kamera: ' + err.message);
  }
}

function stopCamera(triggerTimer = true) {
  if (scanInterval) {
    clearInterval(scanInterval);
    scanInterval = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  document.getElementById('cameraContainer').classList.add('hidden');
  document.getElementById('cameraPlaceholder').classList.remove('hidden');
  document.getElementById('btnStopScan').classList.add('hidden');
  document.getElementById('btnStartScan').classList.remove('hidden');
  if (triggerTimer) {
    setStatus('Scanning dihentikan.');
    startAutoSendTimer();
  }
}

function triggerUnknownFaceNotif() {
  const now = Date.now();
  if (now - lastUnknownNotif > 4000) {
    lastUnknownNotif = now;
    setStatus('WAJAH TIDAK TERDETEKSI / TERDAFTAR', true);
    speak('Wajah tidak terdaftar.');
  }
}

function startScanning() {
  const video = document.getElementById('video');
  const overlay = document.getElementById('overlay');

  scanInterval = setInterval(async () => {
    if (!modelLoaded || video.paused || video.ended) return;

    const displaySize = { width: video.clientWidth, height: video.clientHeight };
    if (displaySize.width === 0 || displaySize.height === 0) return;
    faceapi.matchDimensions(overlay, displaySize);

    const detection = await faceapi
      .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
      .withFaceLandmarks()
      .withFaceDescriptor();

    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);

    if (!detection) return;

    const resized = faceapi.resizeResults(detection, displaySize);
    const box = resized.detection.box;

    let label = 'Wajah tidak terdaftar';
    if (faceMatcher) {
      const bestMatch = faceMatcher.findBestMatch(detection.descriptor);
      if (bestMatch.label !== 'unknown') {
        const nisn = bestMatch.label;
        const now = Date.now();
        if (!cooldownMap[nisn] || now - cooldownMap[nisn] > 4000) {
          cooldownMap[nisn] = now;
          const list = await getAllSiswa();
          const siswa = list.find((s) => s.nisn === nisn);
          if (siswa) {
            label = siswa.nama;
            catatAbsen(siswa, 'HADIR');
          }
        } else {
          label = 'Terdeteksi ✓';
        }
      } else {
        triggerUnknownFaceNotif();
      }
    } else {
      triggerUnknownFaceNotif();
    }

    const drawBox = new faceapi.draw.DrawBox(box, { label });
    drawBox.draw(overlay);
  }, 500);
}

async function scanFromFile(file) {
  if (!modelLoaded) {
    alert('Model AI belum siap, tunggu sebentar.');
    return;
  }

  try {
    const img = await faceapi.bufferToImage(file);
    const detection = await faceapi
      .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
      .withFaceLandmarks()
      .withFaceDescriptor();

    if (!detection) {
      setStatus('WAJAH TIDAK TERDETEKSI / TERDAFTAR', true);
      speak('Wajah tidak terdeteksi.');
      return;
    }

    if (!faceMatcher) {
      setStatus('WAJAH TIDAK TERDETEKSI / TERDAFTAR', true);
      speak('Wajah tidak terdaftar.');
      return;
    }

    const bestMatch = faceMatcher.findBestMatch(detection.descriptor);
    if (bestMatch.label === 'unknown') {
      setStatus('WAJAH TIDAK TERDETEKSI / TERDAFTAR', true);
      speak('Wajah tidak terdaftar.');
      return;
    }

    const list = await getAllSiswa();
    const siswa = list.find((s) => s.nisn === bestMatch.label);
    if (siswa) {
      catatAbsen(siswa, 'HADIR');
    }
  } catch (err) {
    alert('Gagal memproses gambar: ' + err.message);
  }
}

// =========================================
// 6. HELPER DAFTAR KELAS & COUNTER
// =========================================
async function getUniqueKelasList() {
  const siswaList = await getAllSiswa();
  return [...new Set(
    siswaList
      .map((s) => String(s.kelas || '').trim().toUpperCase())
      .filter((k) => k !== '')
  )].sort();
}

async function populateKelasHomeDropdown() {
  const kelasSet = await getUniqueKelasList();
  const select = document.getElementById('selectKelasHome');
  const prevVal = (select.value || '').trim().toUpperCase();
  select.innerHTML = '';

  if (kelasSet.length === 0) {
    select.innerHTML = '<option value="">(Kosong)</option>';
    return;
  }

  kelasSet.forEach((k) => {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    select.appendChild(opt);
  });

  select.value = (prevVal && kelasSet.includes(prevVal)) ? prevVal : kelasSet[0];
}

async function populateKelasDataDropdown() {
  const kelasSet = await getUniqueKelasList();
  const select = document.getElementById('selectKelasData');
  const prevVal = (select.value || '').trim().toUpperCase();
  select.innerHTML = '<option value="">-- Pilih Kelas --</option>';

  kelasSet.forEach((k) => {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    select.appendChild(opt);
  });

  if (prevVal && kelasSet.includes(prevVal)) {
    select.value = prevVal;
  }
}

async function populateKelasRekapDropdown() {
  const kelasSet = await getUniqueKelasList();
  const select = document.getElementById('selectKelasRekap');
  const prevVal = (select.value || '').trim().toUpperCase();
  select.innerHTML = '<option value="">-- Pilih Kelas --</option>';

  kelasSet.forEach((k) => {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    select.appendChild(opt);
  });

  if (prevVal && kelasSet.includes(prevVal)) {
    select.value = prevVal;
  }
}

async function updateCounters() {
  const siswaList = await getAllSiswa();
  const absenList = getAbsenHariIni();
  const kegiatan = getKegiatanAktif();
  const kelasHome = getKelasHomeAktif();
  const isShalat = isKegiatanShalat(kegiatan);

  const nisnSudah = new Set(absenList.filter((a) => a.kegiatan === kegiatan).map((a) => a.nisn));

  const filteredSiswa = siswaList.filter((s) => {
    const kelasSiswa = String(s.kelas || '').trim().toUpperCase();
    if (kelasHome && kelasSiswa !== kelasHome) return false;
    if (isShalat && isNonMuslim(s)) return false;
    return true;
  });

  const belumCount = filteredSiswa.filter((s) => !nisnSudah.has(s.nisn)).length;

  document.getElementById('countBelum').textContent = belumCount;
  document.getElementById('countRekap').textContent = absenList.length;
}

// =========================================
// 7. MODAL 1: TABEL GRID (HANYA ISI YANG BELUM ABSEN)
// =========================================
async function populateKelasDropdown(preferKelas = null) {
  const kelasSet = await getUniqueKelasList();
  const select = document.getElementById('selectKelasGrid');
  select.innerHTML = '';

  if (kelasSet.length === 0) {
    select.innerHTML = '<option value="">Belum ada data siswa (isi di menu DATA)</option>';
    document.getElementById('tbodyManualGrid').innerHTML = '';
    return;
  }

  kelasSet.forEach((k) => {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    select.appendChild(opt);
  });

  const selected = (preferKelas && kelasSet.includes(preferKelas)) ? preferKelas : kelasSet[0];
  select.value = selected;
  renderManualTable(selected);
}

async function renderManualTable(kelas) {
  const tbody = document.getElementById('tbodyManualGrid');
  tbody.innerHTML = '';
  if (!kelas) return;

  const kegiatan = document.getElementById('selectKegiatanGrid').value;
  const statuses = getStatusListForKegiatan(kegiatan);
  const isShalat = isKegiatanShalat(kegiatan);

  const siswaList = (await getAllSiswa())
    .filter((s) => String(s.kelas || '').trim().toUpperCase() === kelas)
    .sort((a, b) => a.nama.localeCompare(b.nama));

  const absenList = getAbsenHariIni().filter((a) => a.kegiatan === kegiatan);
  const mapSudah = {};
  absenList.forEach((a) => { mapSudah[a.nisn] = a; });

  siswaList.forEach((s, idx) => {
    const rec = mapSudah[s.nisn];
    const savedStatus = rec ? rec.status.toUpperCase() : '';
    const nonMuslimDisabled = isShalat && isNonMuslim(s);
    const alreadySavedLocked = Boolean(rec);
    const isLocked = nonMuslimDisabled || alreadySavedLocked;

    const tr = document.createElement('tr');
    if (nonMuslimDisabled) {
      tr.classList.add('row-nonmuslim');
    } else if (alreadySavedLocked) {
      tr.classList.add('row-saved');
    }

    const radiosHtml = statuses.map((st) => {
      const isChecked = savedStatus === st.toUpperCase();
      return `
        <label class="radio-pill ${isChecked ? 'selected' : ''}" style="${isLocked ? 'opacity:0.65; cursor:not-allowed;' : ''}">
          <input type="radio" name="status_${s.nisn}" value="${st}" data-nisn="${s.nisn}" ${isChecked ? 'checked' : ''} ${isLocked ? 'disabled' : ''} />
          <span>${st}</span>
        </label>
      `;
    }).join('');

    tr.innerHTML = `
      <td class="td-no">${idx + 1}</td>
      <td class="td-nama">
        <strong>${s.nama}</strong>
        <small>NISN: ${s.nisn}${s.jk ? ` • ${s.jk}` : ''}${s.agama ? ` • ${s.agama}` : ''}</small>
        ${nonMuslimDisabled ? '<span class="badge-nonmuslim">Non-Muslim</span>' : (rec ? `<span class="badge-tercatat">✓ ${rec.status} (${rec.jam})</span>` : '')}
      </td>
      <td class="td-status">
        <div class="radio-group">
          ${radiosHtml}
        </div>
      </td>
    `;

    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('input[type="radio"]:not(:disabled)').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const group = e.target.closest('.radio-group');
      group.querySelectorAll('.radio-pill').forEach((lbl) => lbl.classList.remove('selected'));
      e.target.closest('.radio-pill').classList.add('selected');
    });
  });
}

// =========================================
// 8. MODAL 2 (POIN 6): LIHAT & EDIT DATA PER KELAS
// =========================================
async function renderSiswaData() {
  const selectedKelas = (document.getElementById('selectKelasData').value || '').trim().toUpperCase();
  const container = document.getElementById('listSiswaData');
  container.innerHTML = '';

  if (!selectedKelas) {
    container.innerHTML = '<small style="color:#64748b;">Pilih kelas terlebih dahulu untuk melihat data siswa.</small>';
    return;
  }

  const list = (await getAllSiswa())
    .filter((s) => String(s.kelas || '').trim().toUpperCase() === selectedKelas)
    .sort((a, b) => a.nama.localeCompare(b.nama));

  if (list.length === 0) {
    container.innerHTML = '<small style="color:#64748b;">Tidak ada siswa di kelas ini.</small>';
    return;
  }

  for (const s of list) {
    const hasFace = s.descriptor && s.descriptor.length === 128;
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div>
        <strong>${s.nama}</strong>
        <small>${s.nisn} • ${s.kelas}${s.jk ? ` • ${s.jk}` : ''}${s.agama ? ` • ${s.agama}` : ''}</small>
        <div style="font-size:0.74rem; font-weight:700; color:${hasFace ? '#16a34a' : '#d97706'};">
          ${hasFace ? '✓ Wajah terdaftar' : 'Belum ada wajah'}
        </div>
      </div>
      <div style="display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end;">
        <button class="btn-sm btn-amber" data-edit="${s.nisn}">Edit</button>
        <button class="btn-sm btn-green" data-photo="${s.nisn}">${hasFace ? 'Ulang' : 'Daftar'}</button>
        <button class="btn-sm btn-red" data-del="${s.nisn}">×</button>
      </div>
    `;
    container.appendChild(item);
  }

  container.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nisn = btn.getAttribute('data-edit');
      const siswa = list.find((x) => x.nisn === nisn);
      if (!siswa) return;
      document.getElementById('editSiswaNisn').value = siswa.nisn;
      document.getElementById('editSiswaNisnShow').value = siswa.nisn;
      document.getElementById('editSiswaNama').value = siswa.nama;
      document.getElementById('editSiswaKelas').value = siswa.kelas;
      document.getElementById('editSiswaJk').value = siswa.jk || '';
      document.getElementById('editSiswaAgama').value = siswa.agama || '';
      document.getElementById('modalEditSiswa').classList.remove('hidden');
    });
  });

  container.querySelectorAll('[data-photo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      targetNisnForPhoto = btn.getAttribute('data-photo');
      document.getElementById('facePhotoInput').click();
    });
  });

  container.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nisn = btn.getAttribute('data-del');
      if (confirm(`Hapus siswa NISN ${nisn}?`)) {
        await deleteSiswa(nisn);
        await populateKelasHomeDropdown();
        await populateKelasDataDropdown();
        await renderSiswaData();
        await rebuildFaceMatcher();
        await updateCounters();
      }
    });
  });
}

// =========================================
// 9. MODAL 3: BELUM ABSEN
// =========================================
async function renderBelum() {
  const siswaList = await getAllSiswa();
  const absenList = getAbsenHariIni();
  const kegiatan = getKegiatanAktif();
  const kelasHome = getKelasHomeAktif();
  const isShalat = isKegiatanShalat(kegiatan);
  const nisnSudah = new Set(absenList.filter((a) => a.kegiatan === kegiatan).map((a) => a.nisn));

  const belumList = siswaList.filter((s) => {
    const kelasSiswa = String(s.kelas || '').trim().toUpperCase();
    if (kelasHome && kelasSiswa !== kelasHome) return false;
    if (isShalat && isNonMuslim(s)) return false;
    return !nisnSudah.has(s.nisn);
  });

  const container = document.getElementById('listBelum');
  container.innerHTML = `<div style="font-size:0.8rem; font-weight:700; color:#14532d; margin-bottom:6px;">Kegiatan: ${kegiatan} | Kelas: ${kelasHome || '(Kosong)'}</div>`;

  if (belumList.length === 0) {
    container.innerHTML += '<small style="color:#16a34a;">Semua siswa sudah absen (atau belum ada data master).</small>';
    return;
  }

  for (const s of belumList) {
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div>
        <strong>${s.nama}</strong>
        <small>${s.nisn} • ${s.kelas}</small>
      </div>
      <button class="btn-sm btn-green" data-hadir-belum="${s.nisn}">Hadir</button>
    `;
    container.appendChild(item);
  }

  container.querySelectorAll('[data-hadir-belum]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nisn = btn.getAttribute('data-hadir-belum');
      const siswa = siswaList.find((x) => x.nisn === nisn);
      if (siswa) {
        catatAbsen(siswa, 'HADIR');
        renderBelum();
      }
    });
  });
}

// =========================================
// 10. MODAL 4: REKAP (FILTER KELAS, CARI & EDIT ABSEN)
// =========================================
function renderRekap() {
  const list = getAbsenHariIni();
  const selectedKelas = (document.getElementById('selectKelasRekap').value || '').trim().toUpperCase();
  const keyword = (document.getElementById('searchRekap').value || '').trim().toUpperCase();
  const container = document.getElementById('listRekap');
  container.innerHTML = '';

  if (!selectedKelas) {
    container.innerHTML = '<small style="color:#64748b;">Pilih kelas terlebih dahulu untuk menampilkan data rekap.</small>';
    return;
  }

  const filtered = list
    .map((a, idx) => ({ ...a, originalIndex: idx }))
    .filter((a) => {
      if (String(a.kelas || '').trim().toUpperCase() !== selectedKelas) return false;
      if (keyword && !String(a.nama || '').toUpperCase().includes(keyword)) return false;
      return true;
    });

  if (filtered.length === 0) {
    container.innerHTML = '<small style="color:#64748b;">Tidak ada data absen yang cocok.</small>';
    return;
  }

  filtered.forEach((a) => {
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div>
        <strong>${a.nama}</strong>
        <small>${a.kelas} • ${a.kegiatan} • <b>${a.status}</b></small>
      </div>
      <div style="display:flex; align-items:center; gap:6px;">
        <span style="font-size:0.78rem; font-weight:700; color:#16a34a;">${a.jam}</span>
        <button class="btn-sm btn-amber" data-edit-absen="${a.originalIndex}" style="padding:5px 8px;">Edit</button>
      </div>
    `;
    container.appendChild(item);
  });

  container.querySelectorAll('[data-edit-absen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-edit-absen'));
      const rec = list[idx];
      if (!rec) return;

      document.getElementById('editAbsenIndex').value = idx;
      document.getElementById('editAbsenInfo').textContent = `${rec.nama} (${rec.kelas}) — ${rec.kegiatan}`;

      const select = document.getElementById('editAbsenStatus');
      select.innerHTML = '';
      const statuses = getStatusListForKegiatan(rec.kegiatan);
      statuses.forEach((st) => {
        const opt = document.createElement('option');
        opt.value = st.toUpperCase();
        opt.textContent = st.toUpperCase();
        if (st.toUpperCase() === String(rec.status).toUpperCase()) opt.selected = true;
        select.appendChild(opt);
      });

      document.getElementById('modalEditAbsen').classList.remove('hidden');
    });
  });
}

// =========================================
// 11. EXPORT EXCEL & LIHAT REKAPAN (TABEL POPUP)
// =========================================
const NAMA_BULAN = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

function getNamaBulanFromDate(dateStr) {
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return '';
  const m = parseInt(parts[1], 10);
  return NAMA_BULAN[m - 1] || '';
}

function formatDateDMY(dateStr) {
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function statusToCode(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'HADIR') return 'H';
  if (s === 'SAKIT') return 'S';
  if (s === 'IZIN') return 'I';
  if (s === 'ALPA') return 'A';
  if (s === 'TERLAMBAT') return 'T';
  if (s === 'HAID') return 'HAID';
  if (s === 'TIDAK SHALAT') return 'TS';
  return s;
}

function getAllAbsenRecords() {
  const allData = getAllAbsenData();
  const allRecords = [];
  Object.keys(allData).sort().forEach((tgl) => {
    const arr = allData[tgl] || [];
    arr.forEach((r) => {
      allRecords.push({ ...r, tanggal: r.tanggal || tgl });
    });
  });
  return allRecords;
}

async function renderTabelRekapanPopup() {
  const wrap = document.getElementById('excelTableWrap');
  const kelas = (document.getElementById('selectKelasRekapan').value || '').trim().toUpperCase();
  const kegiatan = document.getElementById('selectKegiatanRekapan').value;

  if (!kelas) {
    wrap.innerHTML = '<small style="color:#64748b; padding:12px; display:block;">Belum ada data kelas.</small>';
    return;
  }

  const siswaList = (await getAllSiswa())
    .filter((s) => String(s.kelas || '').trim().toUpperCase() === kelas)
    .sort((a, b) => a.nama.localeCompare(b.nama));

  const allRecords = getAllAbsenRecords().filter(
    (r) => String(r.kelas || '').trim().toUpperCase() === kelas && r.kegiatan === kegiatan
  );

  if (siswaList.length === 0) {
    wrap.innerHTML = '<small style="color:#64748b; padding:12px; display:block;">Tidak ada siswa di kelas ini.</small>';
    return;
  }

  let html = '<table class="excel-table"><thead><tr>';

  if (kegiatan === 'MATEMATIKA') {
    const mtkDates = [...new Set(allRecords.map((r) => r.tanggal))].sort();
    const maxP = Math.max(10, mtkDates.length);

    html += '<th>NO</th><th>NISN</th><th class="col-nama-left">NAMA</th>';
    for (let i = 1; i <= maxP; i++) html += `<th>P${i}</th>`;
    html += '</tr></thead><tbody>';

    siswaList.forEach((s, idx) => {
      html += `<tr><td>${idx + 1}</td><td>${s.nisn}</td><td class="col-nama-left">${s.nama}</td>`;
      for (let i = 0; i < maxP; i++) {
        const tgl = mtkDates[i];
        const rec = tgl ? allRecords.find((r) => r.nisn === s.nisn && r.tanggal === tgl) : null;
        html += `<td>${rec ? `${statusToCode(rec.status)} ${formatDateDMY(tgl)}` : ''}</td>`;
      }
      html += '</tr>';
    });
  } else {
    const isShalat = isKegiatanShalat(kegiatan);
    const bulanSet = new Set(allRecords.map((r) => getNamaBulanFromDate(r.tanggal)).filter(Boolean));
    const bulanList = bulanSet.size > 0
      ? NAMA_BULAN.filter((b) => bulanSet.has(b))
      : [NAMA_BULAN[new Date().getMonth()]];

    html += '<th>NO</th><th>NISN</th><th class="col-nama-left">NAMA</th><th>BULAN</th>';
    for (let d = 1; d <= 31; d++) html += `<th>${d}</th>`;
    html += isShalat
      ? '<th>L/P</th><th>H</th><th>S</th><th>I</th><th>A</th><th>HAID</th><th>TS</th>'
      : '<th>L/P</th><th>H</th><th>S</th><th>I</th><th>A</th><th>T</th>';
    html += '</tr></thead><tbody>';

    let no = 1;
    bulanList.forEach((bulan) => {
      siswaList.forEach((s) => {
        let h = 0, sk = 0, iz = 0, a = 0, t = 0, haid = 0, ts = 0;
        let daysHtml = '';

        for (let d = 1; d <= 31; d++) {
          const dayStr = String(d).padStart(2, '0');
          const rec = allRecords.find(
            (r) => r.nisn === s.nisn && getNamaBulanFromDate(r.tanggal) === bulan && String(r.tanggal).endsWith(`-${dayStr}`)
          );
          if (rec) {
            const st = String(rec.status).toUpperCase();
            if (st === 'HADIR') h++;
            else if (st === 'SAKIT') sk++;
            else if (st === 'IZIN') iz++;
            else if (st === 'ALPA') a++;
            else if (st === 'TERLAMBAT') t++;
            else if (st === 'HAID') haid++;
            else if (st === 'TIDAK SHALAT') ts++;
            daysHtml += `<td>${statusToCode(st)}</td>`;
          } else {
            daysHtml += '<td></td>';
          }
        }

        html += `<tr><td>${no++}</td><td>${s.nisn}</td><td class="col-nama-left">${s.nama}</td><td>${bulan}</td>${daysHtml}`;
        html += isShalat
          ? `<td>${s.jk || ''}</td><td>${h}</td><td>${sk}</td><td>${iz}</td><td>${a}</td><td>${haid}</td><td>${ts}</td>`
          : `<td>${s.jk || ''}</td><td>${h}</td><td>${sk}</td><td>${iz}</td><td>${a}</td><td>${t}</td>`;
        html += '</tr>';
      });
    });
  }

  html += '</tbody></table>';
  wrap.innerHTML = html;
}

async function downloadExcelRekap() {
  if (typeof XLSX === 'undefined') {
    alert('Library Excel (SheetJS) belum selesai dimuat. Pastikan ada koneksi internet saat membuka halaman.');
    return;
  }

  const siswaList = (await getAllSiswa()).sort((a, b) => {
    const cmpKelas = (a.kelas || '').localeCompare(b.kelas || '');
    return cmpKelas !== 0 ? cmpKelas : a.nama.localeCompare(b.nama);
  });

  const allRecords = getAllAbsenRecords();

  if (siswaList.length === 0 && allRecords.length === 0) {
    alert('Belum ada data siswa maupun absen untuk diekspor.');
    return;
  }

  const wb = XLSX.utils.book_new();

  // --- SHEET 1: MASTER SISWA ---
  const masterRows = [['NISN', 'NAMA', 'KELAS', 'AGAMA', 'QR KODE']];
  siswaList.forEach((s) => {
    masterRows.push([s.nisn, s.nama, s.kelas || '', s.agama || '', '']);
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(masterRows), 'MASTER SISWA');

  // --- SHEET 2: HASIL ABSEN ---
  const hasilRows = [['TANGGAL', 'WAKTU SCAN', 'NISN', 'NAMA', 'KELAS', 'KEGIATAN', 'STATUS', 'BULAN', 'JAM']];
  allRecords.forEach((r) => {
    hasilRows.push([
      r.tanggal, r.jam, r.nisn, r.nama, r.kelas, r.kegiatan, r.status,
      getNamaBulanFromDate(r.tanggal), r.jam
    ]);
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(hasilRows), 'HASIL ABSEN');

  // --- SHEET 3: REKAP MTK ---
  const mtkDates = [...new Set(
    allRecords.filter((r) => r.kegiatan === 'MATEMATIKA').map((r) => r.tanggal)
  )].sort();
  const maxP = Math.max(24, mtkDates.length);
  const mtkHeader = ['NO', 'NISN', 'NAMA', 'KELAS'];
  for (let i = 1; i <= maxP; i++) mtkHeader.push(`P${i}`);

  const mtkRows = [mtkHeader];
  siswaList.forEach((s, idx) => {
    const row = [idx + 1, s.nisn, s.nama, s.kelas || ''];
    for (let i = 0; i < maxP; i++) {
      const tgl = mtkDates[i];
      if (!tgl) { row.push(''); continue; }
      const rec = allRecords.find((r) => r.kegiatan === 'MATEMATIKA' && r.nisn === s.nisn && r.tanggal === tgl);
      row.push(rec ? `${statusToCode(rec.status)} ${formatDateDMY(tgl)}` : '');
    }
    mtkRows.push(row);
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(mtkRows), 'REKAP MTK');

  function buildMonthlySheet(kegiatanName, isPiket = false) {
    const bulanSet = new Set();
    allRecords.filter((r) => r.kegiatan === kegiatanName).forEach((r) => {
      const b = getNamaBulanFromDate(r.tanggal);
      if (b) bulanSet.add(b);
    });
    const bulanList = bulanSet.size > 0
      ? NAMA_BULAN.filter((b) => bulanSet.has(b))
      : [NAMA_BULAN[new Date().getMonth()]];

    const header = ['NO', 'NISN', 'NAMA', 'KELAS', 'BULAN'];
    for (let d = 1; d <= 31; d++) header.push(d);
    if (isPiket) header.push('L/P', 'H', 'S', 'I', 'A', 'Hari Aktif Sekolah', 'TERLAMBAT');
    else header.push('L/P', 'H', 'S', 'I', 'A', 'HAID', 'TS');

    const rows = [header];
    let no = 1;
    bulanList.forEach((bulan) => {
      const activeDaysInMonth = new Set(
        allRecords.filter((r) => r.kegiatan === kegiatanName && getNamaBulanFromDate(r.tanggal) === bulan).map((r) => r.tanggal)
      ).size;

      siswaList.forEach((s) => {
        const row = [no++, s.nisn, s.nama, s.kelas || '', bulan];
        let h = 0, sk = 0, iz = 0, a = 0, t = 0, haid = 0, ts = 0;

        for (let d = 1; d <= 31; d++) {
          const dayStr = String(d).padStart(2, '0');
          const rec = allRecords.find(
            (r) => r.kegiatan === kegiatanName && r.nisn === s.nisn && getNamaBulanFromDate(r.tanggal) === bulan && String(r.tanggal).endsWith(`-${dayStr}`)
          );
          if (rec) {
            const st = String(rec.status).toUpperCase();
            if (st === 'HADIR') h++;
            else if (st === 'SAKIT') sk++;
            else if (st === 'IZIN') iz++;
            else if (st === 'ALPA') a++;
            else if (st === 'TERLAMBAT') t++;
            else if (st === 'HAID') haid++;
            else if (st === 'TIDAK SHALAT') ts++;
            row.push(statusToCode(st));
          } else {
            row.push('');
          }
        }
        if (isPiket) row.push(s.jk || '', h, sk, iz, a, activeDaysInMonth, t);
        else row.push(s.jk || '', h, sk, iz, a, haid, ts);
        rows.push(row);
      });
    });

    return XLSX.utils.aoa_to_sheet(rows);
  }

  XLSX.utils.book_append_sheet(wb, buildMonthlySheet('SHALAT DZUHUR', false), 'REKAP SHALAT DZUHUR');
  XLSX.utils.book_append_sheet(wb, buildMonthlySheet('SHALAT ASHAR', false), 'REKAP SHALAT ASHAR');
  XLSX.utils.book_append_sheet(wb, buildMonthlySheet('PIKET HARIAN', true), 'REKAP PIKET HARIAN');

  // --- SHEET 7: TOTAL ---
  const totalRows = [['NAMA', 'HADIR', 'SAKIT', 'IZIN', 'ALPA', 'TERLAMBAT', 'HAID', 'TIDAK SHALAT']];
  siswaList.forEach((s) => {
    let h = 0, sk = 0, iz = 0, a = 0, t = 0, haid = 0, ts = 0;
    allRecords.filter((r) => r.nisn === s.nisn).forEach((r) => {
      const st = String(r.status).toUpperCase();
      if (st === 'HADIR') h++;
      else if (st === 'SAKIT') sk++;
      else if (st === 'IZIN') iz++;
      else if (st === 'ALPA') a++;
      else if (st === 'TERLAMBAT') t++;
      else if (st === 'HAID') haid++;
      else if (st === 'TIDAK SHALAT') ts++;
    });
    totalRows.push([s.nama, h, sk, iz, a, t, haid, ts]);
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(totalRows), 'TOTAL');

  XLSX.writeFile(wb, `ABSEN_WAJAH_${getTodayKey()}.xlsx`);
}

// =========================================
// 12. HAPUS CACHE & MUAT ULANG (DATA AMAN)
// =========================================
async function clearAppCacheAndReload() {
  if (!confirm('Hapus cache tampilan dan muat ulang aplikasi versi terbaru?\n\nData siswa, foto wajah, dan rekap absen TIDAK akan terhapus.')) {
    return;
  }

  try {
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((name) => caches.delete(name)));
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((reg) => reg.unregister()));
    }
    const baseUrl = window.location.href.split('?')[0];
    window.location.replace(`${baseUrl}?update=${Date.now()}`);
  } catch (err) {
    window.location.reload(true);
  }
}

// =========================================
// 13. INISIALISASI & EVENT LISTENERS
// =========================================
document.addEventListener('DOMContentLoaded', async () => {
  db = await openDB();
  await loadCameraList();
  await populateKelasHomeDropdown();
  await updateCounters();
  loadModels();

  document.getElementById('selectKegiatan').addEventListener('change', () => {
    updateCounters();
    setStatus(`Pilih kegiatan: ${getKegiatanAktif()}`);
  });

  document.getElementById('selectKelasHome').addEventListener('change', () => {
    updateCounters();
    setStatus(`Filter kelas: ${getKelasHomeAktif()}`);
  });

  document.getElementById('btnStartScan').addEventListener('click', startCamera);
  document.getElementById('btnStopScan').addEventListener('click', () => stopCamera(true));
  document.getElementById('btnKirimSheets').addEventListener('click', () => kirimKeSheets(false));

  document.getElementById('scanFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) {
      await scanFromFile(file);
      e.target.value = '';
    }
  });

  document.getElementById('btnInfo').addEventListener('click', () => {
    alert('ABSEN WAJAH SISWA (PWA Lokal)\n\n• Pilih Kegiatan & Kelas di halaman awal.\n• Tombol KIRIM: Kirim hasil absen hari ini ke Google Sheets (HASIL ABSEN) dengan jam asli scan dan urut dari awal ke akhir. Otomatis kirim 10 menit setelah Stop Scanning.\n• Tombol DATA: Import CSV, Bulk Foto, Lihat Rekapan, Download Excel 7 Sheet, Backup/Restore Wajah (.json), Hapus Cache & Edit Data per kelas.\n• Tombol INPUT MANUAL: Tabel Grid (hanya mengisi yang belum absen; siswa sudah absen & non-muslim terkunci).\n• Tombol Rekap: Pilih kelas/cari nama lalu klik Edit untuk mengubah status & jam siswa.');
  });

  document.getElementById('btnClearCache').addEventListener('click', clearAppCacheAndReload);

  // Buka Modal INPUT MANUAL
  document.getElementById('btnOpenManual').addEventListener('click', async () => {
    document.getElementById('selectKegiatanGrid').value = getKegiatanAktif();
    const kelasHome = getKelasHomeAktif();
    await populateKelasDropdown(kelasHome || null);
    document.getElementById('modalManual').classList.remove('hidden');
  });

  document.getElementById('selectKegiatanGrid').addEventListener('change', () => {
    renderManualTable(document.getElementById('selectKelasGrid').value);
  });

  document.getElementById('selectKelasGrid').addEventListener('change', (e) => {
    renderManualTable(e.target.value);
  });

  // Simpan dari Tabel Grid: HANYA simpan siswa yang belum absen (allowUpdate = false)
  document.getElementById('btnSaveGrid').addEventListener('click', async () => {
    const checkedRadios = Array.from(document.querySelectorAll('#tbodyManualGrid input[type="radio"]:checked:not(:disabled)'));
    if (checkedRadios.length === 0) {
      alert('Pilih status kehadiran untuk siswa yang belum absen terlebih dahulu.');
      return;
    }

    const kegiatan = document.getElementById('selectKegiatanGrid').value;
    const allSiswa = await getAllSiswa();
    let count = 0;

    for (const radio of checkedRadios) {
      const nisn = radio.getAttribute('data-nisn');
      const status = radio.value;
      const siswa = allSiswa.find((s) => s.nisn === nisn);
      if (siswa && catatAbsen(siswa, status, kegiatan, false, true)) {
        count++;
      }
    }

    await renderManualTable(document.getElementById('selectKelasGrid').value);
    await updateCounters();
    setStatus(`Input manual selesai: ${count} siswa baru (${kegiatan}) disimpan.`);
    alert(`Berhasil menyimpan ${count} data absen baru untuk ${kegiatan}!`);
  });

  // Buka Modal DATA
  document.getElementById('btnData').addEventListener('click', async () => {
    await populateKelasDataDropdown();
    await renderSiswaData();
    document.getElementById('modalData').classList.remove('hidden');
  });

  document.getElementById('selectKelasData').addEventListener('change', renderSiswaData);

  // Buka Modal Lihat Rekapan (Tabel ala Excel)
  document.getElementById('btnLihatRekapan').addEventListener('click', async () => {
    const kelasSet = await getUniqueKelasList();
    const selKelas = document.getElementById('selectKelasRekapan');
    selKelas.innerHTML = '';
    if (kelasSet.length === 0) {
      selKelas.innerHTML = '<option value="">(Kosong)</option>';
    } else {
      kelasSet.forEach((k) => {
        const opt = document.createElement('option');
        opt.value = k;
        opt.textContent = k;
        selKelas.appendChild(opt);
      });
      const kelasHome = getKelasHomeAktif();
      selKelas.value = (kelasHome && kelasSet.includes(kelasHome)) ? kelasHome : kelasSet[0];
    }
    document.getElementById('selectKegiatanRekapan').value = getKegiatanAktif();
    await renderTabelRekapanPopup();
    document.getElementById('modalLihatRekapan').classList.remove('hidden');
  });

  document.getElementById('selectKelasRekapan').addEventListener('change', renderTabelRekapanPopup);
  document.getElementById('selectKegiatanRekapan').addEventListener('change', renderTabelRekapanPopup);

  // Buka Modal Belum & Rekap
  document.getElementById('btnBelum').addEventListener('click', async () => {
    await renderBelum();
    document.getElementById('modalBelum').classList.remove('hidden');
  });

  document.getElementById('btnRekap').addEventListener('click', async () => {
    await populateKelasRekapDropdown();
    document.getElementById('searchRekap').value = '';
    renderRekap();
    document.getElementById('modalRekap').classList.remove('hidden');
  });

  document.getElementById('selectKelasRekap').addEventListener('change', renderRekap);
  document.getElementById('searchRekap').addEventListener('input', renderRekap);

  // Tutup Modal
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close).classList.add('hidden');
    });
  });

  // Submit Edit Data Siswa
  document.getElementById('formEditSiswa').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nisn = document.getElementById('editSiswaNisn').value;
    const list = await getAllSiswa();
    const siswa = list.find((s) => s.nisn === nisn);
    if (!siswa) return;

    siswa.nama = document.getElementById('editSiswaNama').value.trim().toUpperCase();
    siswa.kelas = document.getElementById('editSiswaKelas').value.trim().toUpperCase();
    siswa.jk = document.getElementById('editSiswaJk').value;
    siswa.agama = document.getElementById('editSiswaAgama').value;

    await saveSiswa(siswa);
    document.getElementById('modalEditSiswa').classList.add('hidden');
    await populateKelasHomeDropdown();
    await populateKelasDataDropdown();
    await renderSiswaData();
    await updateCounters();
    alert(`Data ${siswa.nama} berhasil diperbarui!`);
  });

  // Submit Edit Status Absen (Hanya siswa yg diedit yg berubah status & jamnya)
  document.getElementById('formEditAbsen').addEventListener('submit', (e) => {
    e.preventDefault();
    const idx = Number(document.getElementById('editAbsenIndex').value);
    const newStatus = document.getElementById('editAbsenStatus').value;
    const list = getAbsenHariIni();
    if (!list[idx]) return;

    if (list[idx].status !== newStatus) {
      list[idx].status = newStatus;
      list[idx].jam = new Date().toLocaleTimeString('id-ID', { hour12: false });
      saveAbsenHariIni(list);
    }

    document.getElementById('modalEditAbsen').classList.add('hidden');
    renderRekap();
    updateCounters();
    setStatus(`Status ${list[idx].nama} diubah menjadi ${newStatus} (${list[idx].jam}).`);
  });

  // Tambah siswa manual (Poin 5)
  document.getElementById('formAddSiswa').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nisn = document.getElementById('inputNisn').value.trim();
    const nama = document.getElementById('inputNama').value.trim().toUpperCase();
    const kelas = document.getElementById('inputKelas').value.trim().toUpperCase();
    if (!nisn || !nama) return;

    await saveSiswa({ nisn, nama, kelas, jk: '', agama: '', descriptor: null });
    e.target.reset();
    await populateKelasHomeDropdown();
    await populateKelasDataDropdown();
    document.getElementById('selectKelasData').value = kelas;
    await renderSiswaData();
    await updateCounters();
    alert(`Siswa ${nama} (${kelas}) berhasil ditambahkan!`);
  });

  // Import CSV Fleksibel
  document.getElementById('csvInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    const existingList = await getAllSiswa();
    const existingMap = {};
    existingList.forEach((s) => { existingMap[s.nisn] = s; });

    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const cols = lines[i].split(/[;,]/).map((c) => c.trim().replace(/^"|"$/g, ''));
      if (cols.length < 2) continue;
      if (i === 0 && cols[0].toUpperCase().includes('NISN')) continue;

      const nisn = cols[0];
      const nama = cols[1].toUpperCase();
      const kelas = (cols[2] || '').toUpperCase();
      const jk = (cols[3] || '').toUpperCase();
      const agama = (cols[4] || '').toUpperCase();

      const old = existingMap[nisn];
      await saveSiswa({
        nisn, nama, kelas,
        jk: jk || (old ? old.jk || '' : ''),
        agama: agama || (old ? old.agama || '' : ''),
        descriptor: old ? old.descriptor : null
      });
      count++;
    }

    await populateKelasHomeDropdown();
    await populateKelasDataDropdown();
    await renderSiswaData();
    await updateCounters();
    alert(`Berhasil mengimport ${count} data siswa.`);
    e.target.value = '';
  });

  // Daftar wajah satu-satu
  document.getElementById('facePhotoInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !targetNisnForPhoto) return;
    if (!modelLoaded) {
      alert('Model AI belum selesai dimuat.');
      return;
    }

    try {
      const img = await faceapi.bufferToImage(file);
      const detection = await faceapi
        .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
        .withFaceLandmarks()
        .withFaceDescriptor();

      if (!detection) {
        alert('Wajah tidak terdeteksi di foto. Gunakan foto menghadap depan dengan cahaya cukup.');
        return;
      }

      const list = await getAllSiswa();
      const siswa = list.find((s) => s.nisn === targetNisnForPhoto);
      if (siswa) {
        siswa.descriptor = Array.from(detection.descriptor);
        await saveSiswa(siswa);
        await renderSiswaData();
        await rebuildFaceMatcher();
        alert(`Wajah ${siswa.nama} berhasil didaftarkan!`);
      }
    } catch (err) {
      alert('Gagal memproses foto: ' + err.message);
    } finally {
      e.target.value = '';
      targetNisnForPhoto = null;
    }
  });

  // Import Banyak Foto Wajah Sekaligus
  document.getElementById('bulkFaceInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files);
    if (files.length === 0) return;

    if (!modelLoaded) {
      alert('Model AI belum selesai dimuat, tunggu sebentar ya.');
      e.target.value = '';
      return;
    }

    const statusEl = document.getElementById('bulkStatus');
    const allSiswa = await getAllSiswa();
    let berhasil = 0, gagal = 0, tidakCocok = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const nisnFile = file.name.replace(/\.[^/.]+$/, '').trim();
      statusEl.textContent = `Memproses ${i + 1} / ${files.length}: ${file.name}...`;

      const siswa = allSiswa.find((s) => s.nisn === nisnFile);
      if (!siswa) { tidakCocok++; continue; }

      try {
        const img = await faceapi.bufferToImage(file);
        const detection = await faceapi
          .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
          .withFaceLandmarks()
          .withFaceDescriptor();

        if (!detection) { gagal++; continue; }

        siswa.descriptor = Array.from(detection.descriptor);
        await saveSiswa(siswa);
        berhasil++;
      } catch (err) {
        gagal++;
      }
    }

    await renderSiswaData();
    await rebuildFaceMatcher();
    statusEl.textContent = `Selesai! Berhasil: ${berhasil} | Gagal deteksi: ${gagal} | NISN tidak ditemukan: ${tidakCocok}`;
    alert(`Proses selesai!\n\n✓ Berhasil: ${berhasil}\n✗ Gagal deteksi wajah: ${gagal}\n? NISN tidak cocok: ${tidakCocok}`);
    e.target.value = '';
  });

  // Download Excel
  document.getElementById('btnExportExcel').addEventListener('click', downloadExcelRekap);
  document.getElementById('btnExportExcel2').addEventListener('click', downloadExcelRekap);

  // Reset hari ini
  document.getElementById('btnClearAbsen').addEventListener('click', () => {
    if (confirm('Yakin hapus semua rekap absen hari ini?')) {
      saveAbsenHariIni([]);
      stopAutoSendTimer();
      renderRekap();
      updateCounters();
    }
  });

  // Backup JSON
  document.getElementById('btnBackupJson').addEventListener('click', async () => {
    const list = await getAllSiswa();
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `BACKUP_WAJAH_${getTodayKey()}.json`;
    link.click();
    URL.revokeObjectURL(url);
  });

  // Restore JSON
  document.getElementById('restoreJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const list = JSON.parse(text);
      for (const s of list) {
        if (s.nisn && s.nama) await saveSiswa(s);
      }
      await populateKelasHomeDropdown();
      await populateKelasDataDropdown();
      await renderSiswaData();
      await rebuildFaceMatcher();
      await updateCounters();
      alert(`Berhasil restore ${list.length} data siswa & wajah.`);
    } catch (err) {
      alert('File JSON tidak valid.');
    } finally {
      e.target.value = '';
    }
  });
});
