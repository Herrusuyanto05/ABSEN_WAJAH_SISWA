// =========================================
// 1. KONFIGURASI & REGISTRASI PWA
// =========================================
const MODEL_URL = 'https://justadudewhohacks.github.io/face-api.js/models';
const DB_NAME = 'AbsenWajahDB';
const DB_VERSION = 1;
const STORE_SISWA = 'siswa';
const STORAGE_ABSEN_KEY = 'absen_wajah_rekap';

let db = null;
let modelLoaded = false;
let stream = null;
let useFrontCamera = true;
let scanInterval = null;
let faceMatcher = null;
let cooldownMap = {}; // cegah scan berulang dalam 4 detik
let targetNisnForPhoto = null;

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
// 3. LOCALSTORAGE (REKAP ABSEN HARIAN)
// =========================================
function getTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function getAbsenHariIni() {
  const raw = localStorage.getItem(STORAGE_ABSEN_KEY);
  const all = raw ? JSON.parse(raw) : {};
  return all[getTodayKey()] || [];
}

function saveAbsenHariIni(list) {
  const raw = localStorage.getItem(STORAGE_ABSEN_KEY);
  const all = raw ? JSON.parse(raw) : {};
  all[getTodayKey()] = list;
  localStorage.setItem(STORAGE_ABSEN_KEY, JSON.stringify(all));
}

function catatAbsen(siswa) {
  const list = getAbsenHariIni();
  const now = new Date();
  const jam = now.toLocaleTimeString('id-ID', { hour12: false });

  // Cek apakah sudah tercatat hari ini
  const sudahAda = list.find((item) => item.nisn === siswa.nisn);
  if (sudahAda) {
    showFeedback(`${siswa.nama} sudah absen (${sudahAda.jam})`);
    speak(`${siswa.nama}, sudah absen.`);
    return;
  }

  const record = {
    tanggal: getTodayKey(),
    jam,
    nisn: siswa.nisn,
    nama: siswa.nama,
    kelas: siswa.kelas,
    status: 'HADIR'
  };

  list.unshift(record);
  saveAbsenHariIni(list);
  renderAbsen();

  const lastScanInfo = document.getElementById('lastScanInfo');
  lastScanInfo.innerHTML = `<strong>${siswa.nama}</strong> (${siswa.kelas})<br/><small>Hadir pukul ${jam}</small>`;

  showFeedback(`HADIR: ${siswa.nama}`);
  speak(`Terima kasih ${siswa.nama}, hadir.`);
}

// =========================================
// 4. SUARA & FEEDBACK
// =========================================
function speak(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = 'id-ID';
  utter.rate = 1.05;
  window.speechSynthesis.speak(utter);
}

let feedbackTimer = null;
function showFeedback(text) {
  const el = document.getElementById('scanFeedback');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 3000);
}

// =========================================
// 5. LOAD MODEL FACE-API.JS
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

  if (labeled.length > 0) {
    // threshold 0.55 cukup seimbang (tidak terlalu ketat, tidak asal cocok)
    faceMatcher = new faceapi.FaceMatcher(labeled, 0.55);
  } else {
    faceMatcher = null;
  }
}

// =========================================
// 6. KAMERA & SCAN WAJAH REAL-TIME
// =========================================
async function startCamera() {
  const video = document.getElementById('video');
  stopCamera();

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: useFrontCamera ? 'user' : 'environment' },
      audio: false
    });
    video.srcObject = stream;
    video.onloadedmetadata = () => {
      video.play();
      startScanning();
    };
  } catch (err) {
    alert('Tidak bisa mengakses kamera: ' + err.message);
  }
}

function stopCamera() {
  if (scanInterval) {
    clearInterval(scanInterval);
    scanInterval = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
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

    if (detection) {
      const resized = faceapi.resizeResults(detection, displaySize);
      const box = resized.detection.box;

      let label = 'Wajah tidak dikenal';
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
              catatAbsen(siswa);
            }
          } else {
            label = 'Terdeteksi ✓';
          }
        }
      }

      const drawBox = new faceapi.draw.DrawBox(box, { label });
      drawBox.draw(overlay);
    }
  }, 500);
}

// =========================================
// 7. RENDER DATA SISWA & REKAP
// =========================================
async function renderSiswa() {
  const list = await getAllSiswa();
  list.sort((a, b) => a.nama.localeCompare(b.nama));
  document.getElementById('countSiswa').textContent = list.length;

  const container = document.getElementById('listSiswa');
  container.innerHTML = '';

  if (list.length === 0) {
    container.innerHTML = '<p class="hint">Belum ada data siswa. Import CSV atau tambah manual.</p>';
    return;
  }

  for (const s of list) {
    const hasFace = s.descriptor && s.descriptor.length === 128;
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div class="item-info">
        <strong>${s.nama}</strong>
        <small>${s.nisn} • ${s.kelas}</small>
        <div class="${hasFace ? 'badge-ok' : 'badge-wait'}">
          ${hasFace ? '✓ Wajah terdaftar' : 'Belum ada wajah'}
        </div>
      </div>
      <div style="display:flex; gap:6px;">
        <button class="btn-sm btn-primary" data-photo="${s.nisn}">${hasFace ? 'Ulang' : 'Daftar'}</button>
        <button class="btn-sm btn-danger" data-del="${s.nisn}">Hapus</button>
      </div>
    `;
    container.appendChild(item);
  }

  container.querySelectorAll('[data-photo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      targetNisnForPhoto = btn.getAttribute('data-photo');
      document.getElementById('facePhotoInput').click();
    });
  });

  container.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nisn = btn.getAttribute('data-del');
      if (confirm(`Hapus data siswa NISN ${nisn}?`)) {
        await deleteSiswa(nisn);
        await renderSiswa();
        await rebuildFaceMatcher();
      }
    });
  });
}

function renderAbsen() {
  const list = getAbsenHariIni();
  document.getElementById('countAbsen').textContent = list.length;

  const container = document.getElementById('listAbsen');
  container.innerHTML = '';

  if (list.length === 0) {
    container.innerHTML = '<p class="hint">Belum ada absen hari ini.</p>';
    return;
  }

  for (const a of list) {
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div class="item-info">
        <strong>${a.nama}</strong>
        <small>${a.nisn} • ${a.kelas}</small>
      </div>
      <span class="badge-ok">${a.jam}</span>
    `;
    container.appendChild(item);
  }
}

// =========================================
// 8. EVENT LISTENER (NAV, CSV, FOTO, BACKUP)
// =========================================
document.addEventListener('DOMContentLoaded', async () => {
  db = await openDB();
  await renderSiswa();
  renderAbsen();
  loadModels();

  // Navigasi tab bawah
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((t) => t.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });

  // Tombol kamera
  document.getElementById('btnStartCam').addEventListener('click', startCamera);
  document.getElementById('btnSwitchCam').addEventListener('click', () => {
    useFrontCamera = !useFrontCamera;
    startCamera();
  });

  // Tambah siswa manual
  document.getElementById('formAddSiswa').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nisn = document.getElementById('inputNisn').value.trim();
    const nama = document.getElementById('inputNama').value.trim().toUpperCase();
    const kelas = document.getElementById('inputKelas').value.trim().toUpperCase();
    if (!nisn || !nama) return;

    await saveSiswa({ nisn, nama, kelas, descriptor: null });
    e.target.reset();
    await renderSiswa();
    alert(`Siswa ${nama} berhasil ditambahkan.`);
  });

  // Import CSV (NISN,NAMA,KELAS)
  document.getElementById('csvInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    let count = 0;

    for (let i = 0; i < lines.length; i++) {
      const cols = lines[i].split(/[;,]/).map((c) => c.trim().replace(/^"|"$/g, ''));
      if (cols.length < 2) continue;
      if (i === 0 && cols[0].toUpperCase().includes('NISN')) continue; // skip header

      const nisn = cols[0];
      const nama = cols[1].toUpperCase();
      const kelas = (cols[2] || '').toUpperCase();
      await saveSiswa({ nisn, nama, kelas, descriptor: null });
      count++;
    }

    await renderSiswa();
    alert(`Berhasil mengimport ${count} data siswa.`);
    e.target.value = '';
  });

  // Daftar wajah dari foto kamera / galeri
  document.getElementById('facePhotoInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !targetNisnForPhoto) return;
    if (!modelLoaded) {
      alert('Model AI belum selesai dimuat. Tunggu sebentar ya.');
      return;
    }

    try {
      const img = await faceapi.bufferToImage(file);
      const detection = await faceapi
        .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
        .withFaceLandmarks()
        .withFaceDescriptor();

      if (!detection) {
        alert('Wajah tidak terdeteksi di foto tersebut. Coba foto menghadap depan dengan cahaya cukup.');
        return;
      }

      const list = await getAllSiswa();
      const siswa = list.find((s) => s.nisn === targetNisnForPhoto);
      if (siswa) {
        siswa.descriptor = Array.from(detection.descriptor);
        await saveSiswa(siswa);
        await renderSiswa();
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

  // Export CSV rekap absen hari ini
  document.getElementById('btnExportCsv').addEventListener('click', () => {
    const list = getAbsenHariIni();
    if (list.length === 0) {
      alert('Belum ada data absen hari ini.');
      return;
    }

    let csv = 'TANGGAL,JAM,NISN,NAMA,KELAS,STATUS\n';
    for (const a of list) {
      csv += `${a.tanggal},${a.jam},"${a.nisn}","${a.nama}","${a.kelas}",${a.status}\n`;
    }

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ABSEN_WAJAH_${getTodayKey()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  });

  // Reset absen hari ini
  document.getElementById('btnClearAbsen').addEventListener('click', () => {
    if (confirm('Yakin hapus semua rekap absen hari ini?')) {
      saveAbsenHariIni([]);
      renderAbsen();
      document.getElementById('lastScanInfo').textContent = 'Belum ada scan hari ini.';
    }
  });

  // Backup database wajah ke JSON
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

  // Restore database wajah dari JSON
  document.getElementById('restoreJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const list = JSON.parse(text);
      for (const s of list) {
        if (s.nisn && s.nama) {
          await saveSiswa(s);
        }
      }
      await renderSiswa();
      await rebuildFaceMatcher();
      alert(`Berhasil restore ${list.length} data siswa & wajah.`);
    } catch (err) {
      alert('File JSON tidak valid.');
    } finally {
      e.target.value = '';
    }
  });
});
