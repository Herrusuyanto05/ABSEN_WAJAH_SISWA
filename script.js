// =========================================
// 1. KONFIGURASI & REGISTRASI PWA
// =========================================
const MODEL_URL = 'https://justadudewhohacks.github.io/face-api.js/models';
const DB_NAME = 'AbsenWajahDB';
const DB_VERSION = 1;
const STORE_SISWA = 'siswa';
const STORAGE_ABSEN_KEY = 'absen_wajah_rekap_v2';

let db = null;
let modelLoaded = false;
let stream = null;
let scanInterval = null;
let faceMatcher = null;
let cooldownMap = {};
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
// 3. LOCALSTORAGE (REKAP ABSEN HARIAN) & SPEECH NATURAL
// =========================================
function getTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function getKegiatanAktif() {
  return document.getElementById('selectKegiatan').value;
}

function getStatusListForKegiatan(kegiatan) {
  const list = ['Hadir', 'Sakit', 'Izin', 'Alpa'];
  if (kegiatan === 'PIKET HARIAN') {
    list.push('Terlambat');
  }
  if (kegiatan === 'SHALAT DZUHUR' || kegiatan === 'SHALAT ASHAR') {
    list.push('Haid', 'Tidak shalat');
  }
  return list;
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

function setStatus(text) {
  document.getElementById('statusBar').textContent = text;
}

function formatNamaSpeech(nama) {
  return String(nama || '')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function speak(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();

  // Ubah ke huruf kecil semua agar tidak dieja seperti singkatan / tidak kaku
  const naturalText = text.toLowerCase();
  const utter = new SpeechSynthesisUtterance(naturalText);
  utter.lang = 'id-ID';
  utter.rate = 1.0;
  utter.pitch = 1.0;

  // Pilih suara Indonesia yang tersedia jika ada
  const voices = window.speechSynthesis.getVoices();
  const idVoice = voices.find((v) => v.lang.toLowerCase().includes('id'));
  if (idVoice) utter.voice = idVoice;

  window.speechSynthesis.speak(utter);
}

function catatAbsen(siswa, status = 'HADIR', kegiatanOverride = null, allowUpdate = false, silent = false) {
  const kegiatan = kegiatanOverride || getKegiatanAktif();
  const statusUpper = status.toUpperCase();
  const list = getAbsenHariIni();
  const now = new Date();
  const jam = now.toLocaleTimeString('id-ID', { hour12: false });

  const idxAda = list.findIndex((item) => item.nisn === siswa.nisn && item.kegiatan === kegiatan);
  if (idxAda !== -1) {
    if (allowUpdate) {
      list[idxAda].status = statusUpper;
      list[idxAda].jam = jam;
      saveAbsenHariIni(list);
      updateCounters();
      return true;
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

  list.unshift(record);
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

  stopCamera();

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

function stopCamera() {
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
  setStatus('Scanning dihentikan.');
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
              catatAbsen(siswa, 'HADIR');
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

async function scanFromFile(file) {
  if (!modelLoaded) {
    alert('Model AI belum siap, tunggu sebentar.');
    return;
  }
  if (!faceMatcher) {
    alert('Belum ada wajah siswa yang terdaftar di menu DATA.');
    return;
  }

  try {
    const img = await faceapi.bufferToImage(file);
    const detection = await faceapi
      .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
      .withFaceLandmarks()
      .withFaceDescriptor();

    if (!detection) {
      setStatus('Wajah tidak ditemukan di foto tersebut.');
      return;
    }

    const bestMatch = faceMatcher.findBestMatch(detection.descriptor);
    if (bestMatch.label === 'unknown') {
      setStatus('Wajah di foto tidak cocok dengan data siswa.');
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
// 6. COUNTER & RENDER SEMUA MODAL
// =========================================
async function updateCounters() {
  const siswaList = await getAllSiswa();
  const absenList = getAbsenHariIni();
  const kegiatan = getKegiatanAktif();

  const nisnSudah = new Set(absenList.filter((a) => a.kegiatan === kegiatan).map((a) => a.nisn));
  const belumCount = siswaList.filter((s) => !nisnSudah.has(s.nisn)).length;

  document.getElementById('countBelum').textContent = belumCount;
  document.getElementById('countRekap').textContent = absenList.length;
}

// --- MODAL 1: TABEL GRID ABSEN MANUAL (PERSIS GAMBAR 2) ---
async function populateKelasDropdown() {
  const siswaList = await getAllSiswa();
  const kelasSet = [...new Set(siswaList.map((s) => s.kelas || 'TANPA KELAS'))].sort();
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

  renderManualTable(kelasSet[0]);
}

async function renderManualTable(kelas) {
  const tbody = document.getElementById('tbodyManualGrid');
  tbody.innerHTML = '';
  if (!kelas) return;

  const kegiatan = document.getElementById('selectKegiatanGrid').value;
  const statuses = getStatusListForKegiatan(kegiatan);

  const siswaList = (await getAllSiswa())
    .filter((s) => (s.kelas || 'TANPA KELAS') === kelas)
    .sort((a, b) => a.nama.localeCompare(b.nama));

  const absenList = getAbsenHariIni().filter((a) => a.kegiatan === kegiatan);
  const mapSudah = {};
  absenList.forEach((a) => { mapSudah[a.nisn] = a; });

  siswaList.forEach((s, idx) => {
    const rec = mapSudah[s.nisn];
    const savedStatus = rec ? rec.status.toUpperCase() : '';

    const tr = document.createElement('tr');
    if (rec) tr.classList.add('row-saved');

    const radiosHtml = statuses.map((st) => {
      const isChecked = savedStatus === st.toUpperCase();
      return `
        <label class="radio-pill ${isChecked ? 'selected' : ''}">
          <input type="radio" name="status_${s.nisn}" value="${st}" data-nisn="${s.nisn}" ${isChecked ? 'checked' : ''} />
          <span>${st}</span>
        </label>
      `;
    }).join('');

    tr.innerHTML = `
      <td class="td-no">${idx + 1}</td>
      <td class="td-nama">
        <strong>${s.nama}</strong>
        <small>NISN: ${s.nisn}</small>
        ${rec ? `<span class="badge-tercatat">✓ ${rec.status} (${rec.jam})</span>` : ''}
      </td>
      <td class="td-status">
        <div class="radio-group">
          ${radiosHtml}
        </div>
      </td>
    `;

    tbody.appendChild(tr);
  });

  // Highlight pil radio yang sedang dipilih
  tbody.querySelectorAll('input[type="radio"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const group = e.target.closest('.radio-group');
      group.querySelectorAll('.radio-pill').forEach((lbl) => lbl.classList.remove('selected'));
      e.target.closest('.radio-pill').classList.add('selected');
    });
  });
}

// --- MODAL 2: DATA (Master & Daftar Wajah) ---
async function renderSiswaData() {
  const list = await getAllSiswa();
  list.sort((a, b) => a.nama.localeCompare(b.nama));
  const container = document.getElementById('listSiswaData');
  container.innerHTML = '';

  if (list.length === 0) {
    container.innerHTML = '<small style="color:#64748b;">Belum ada data siswa.</small>';
    return;
  }

  for (const s of list) {
    const hasFace = s.descriptor && s.descriptor.length === 128;
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div>
        <strong>${s.nama}</strong>
        <small>${s.nisn} • ${s.kelas}</small>
        <div style="font-size:0.74rem; font-weight:700; color:${hasFace ? '#16a34a' : '#d97706'};">
          ${hasFace ? '✓ Wajah terdaftar' : 'Belum ada wajah'}
        </div>
      </div>
      <div style="display:flex; gap:4px;">
        <button class="btn-sm btn-green" data-photo="${s.nisn}">${hasFace ? 'Ulang' : 'Daftar'}</button>
        <button class="btn-sm btn-red" data-del="${s.nisn}">×</button>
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
      if (confirm(`Hapus siswa NISN ${nisn}?`)) {
        await deleteSiswa(nisn);
        await renderSiswaData();
        await rebuildFaceMatcher();
        await updateCounters();
      }
    });
  });
}

// --- MODAL 3: BELUM ABSEN ---
async function renderBelum() {
  const siswaList = await getAllSiswa();
  const absenList = getAbsenHariIni();
  const kegiatan = getKegiatanAktif();
  const nisnSudah = new Set(absenList.filter((a) => a.kegiatan === kegiatan).map((a) => a.nisn));
  const belumList = siswaList.filter((s) => !nisnSudah.has(s.nisn));

  const container = document.getElementById('listBelum');
  container.innerHTML = `<div style="font-size:0.8rem; font-weight:700; color:#14532d; margin-bottom:6px;">Kegiatan: ${kegiatan}</div>`;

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

// --- MODAL 4: REKAP ---
function renderRekap() {
  const list = getAbsenHariIni();
  const container = document.getElementById('listRekap');
  container.innerHTML = '';

  if (list.length === 0) {
    container.innerHTML = '<small style="color:#64748b;">Belum ada data absen hari ini.</small>';
    return;
  }

  for (const a of list) {
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div>
        <strong>${a.nama}</strong>
        <small>${a.kelas} • ${a.kegiatan} • <b>${a.status}</b></small>
      </div>
      <span style="font-size:0.8rem; font-weight:700; color:#16a34a;">${a.jam}</span>
    `;
    container.appendChild(item);
  }
}

function downloadCsvRekap() {
  const list = getAbsenHariIni();
  if (list.length === 0) {
    alert('Belum ada data absen hari ini.');
    return;
  }
  let csv = 'TANGGAL,JAM,NISN,NAMA,KELAS,KEGIATAN,STATUS\n';
  for (const a of list) {
    csv += `${a.tanggal},${a.jam},"${a.nisn}","${a.nama}","${a.kelas}","${a.kegiatan}",${a.status}\n`;
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `ABSEN_WAJAH_${getTodayKey()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

// =========================================
// 7. HAPUS CACHE & MUAT ULANG (DATA AMAN)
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
// 8. INISIALISASI & EVENT LISTENERS
// =========================================
document.addEventListener('DOMContentLoaded', async () => {
  db = await openDB();
  await loadCameraList();
  await updateCounters();
  loadModels();

  document.getElementById('selectKegiatan').addEventListener('change', () => {
    updateCounters();
    setStatus(`Pilih kegiatan: ${getKegiatanAktif()}`);
  });

  document.getElementById('btnStartScan').addEventListener('click', startCamera);
  document.getElementById('btnStopScan').addEventListener('click', stopCamera);

  document.getElementById('scanFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) {
      await scanFromFile(file);
      e.target.value = '';
    }
  });

  document.getElementById('btnInfo').addEventListener('click', () => {
    alert('ABSEN WAJAH SISWA (PWA Lokal)\n\n• Tombol DATA: Import CSV, import banyak foto sekaligus, tambah siswa, daftar wajah satu-satu, download rekap, backup JSON & Hapus Cache.\n• Tombol INPUT MANUAL: Tabel Grid Absen Manual (Hadir, Sakit, Izin, Alpa, Terlambat khusus Piket Harian, Haid & Tidak shalat khusus Shalat).\n• Klik Start Scanning untuk absen wajah.');
  });

  // Tombol Hapus Cache di menu DATA
  document.getElementById('btnClearCache').addEventListener('click', clearAppCacheAndReload);

  // Buka Modal INPUT MANUAL (Tabel Grid Persis Gambar 2)
  document.getElementById('btnOpenManual').addEventListener('click', async () => {
    document.getElementById('selectKegiatanGrid').value = getKegiatanAktif();
    await populateKelasDropdown();
    document.getElementById('modalManual').classList.remove('hidden');
  });

  document.getElementById('selectKegiatanGrid').addEventListener('change', () => {
    const kelas = document.getElementById('selectKelasGrid').value;
    renderManualTable(kelas);
  });

  document.getElementById('selectKelasGrid').addEventListener('change', (e) => {
    renderManualTable(e.target.value);
  });

  document.getElementById('btnSaveGrid').addEventListener('click', async () => {
    const checkedRadios = Array.from(document.querySelectorAll('#tbodyManualGrid input[type="radio"]:checked'));
    if (checkedRadios.length === 0) {
      alert('Pilih status kehadiran minimal untuk 1 siswa.');
      return;
    }

    const kegiatan = document.getElementById('selectKegiatanGrid').value;
    const allSiswa = await getAllSiswa();
    let count = 0;

    for (const radio of checkedRadios) {
      const nisn = radio.getAttribute('data-nisn');
      const status = radio.value;
      const siswa = allSiswa.find((s) => s.nisn === nisn);
      if (siswa && catatAbsen(siswa, status, kegiatan, true, true)) {
        count++;
      }
    }

    const kelas = document.getElementById('selectKelasGrid').value;
    await renderManualTable(kelas);
    await updateCounters();
    setStatus(`Input manual selesai: ${count} data siswa (${kegiatan}) disimpan.`);
    alert(`Berhasil menyimpan ${count} data absen untuk ${kegiatan}!`);
  });

  // Buka Modal DATA
  document.getElementById('btnData').addEventListener('click', async () => {
    await renderSiswaData();
    document.getElementById('modalData').classList.remove('hidden');
  });

  // Buka Modal Belum & Rekap
  document.getElementById('btnBelum').addEventListener('click', async () => {
    await renderBelum();
    document.getElementById('modalBelum').classList.remove('hidden');
  });

  document.getElementById('btnRekap').addEventListener('click', () => {
    renderRekap();
    document.getElementById('modalRekap').classList.remove('hidden');
  });

  // Tutup Modal
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close).classList.add('hidden');
    });
  });

  // Tambah siswa manual di menu DATA
  document.getElementById('formAddSiswa').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nisn = document.getElementById('inputNisn').value.trim();
    const nama = document.getElementById('inputNama').value.trim().toUpperCase();
    const kelas = document.getElementById('inputKelas').value.trim().toUpperCase();
    if (!nisn || !nama) return;

    await saveSiswa({ nisn, nama, kelas, descriptor: null });
    e.target.reset();
    await renderSiswaData();
    await updateCounters();
  });

  // Import CSV di menu DATA
  document.getElementById('csvInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    let count = 0;

    for (let i = 0; i < lines.length; i++) {
      const cols = lines[i].split(/[;,]/).map((c) => c.trim().replace(/^"|"$/g, ''));
      if (cols.length < 2) continue;
      if (i === 0 && cols[0].toUpperCase().includes('NISN')) continue;

      const nisn = cols[0];
      const nama = cols[1].toUpperCase();
      const kelas = (cols[2] || '').toUpperCase();
      await saveSiswa({ nisn, nama, kelas, descriptor: null });
      count++;
    }

    await renderSiswaData();
    await updateCounters();
    alert(`Berhasil mengimport ${count} data siswa.`);
    e.target.value = '';
  });

  // Daftar wajah satu-satu per siswa di menu DATA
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

  // Import Banyak Foto Wajah Sekaligus (nama file = NISN)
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
    let berhasil = 0;
    let gagal = 0;
    let tidakCocok = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const nisnFile = file.name.replace(/\.[^/.]+$/, '').trim();
      statusEl.textContent = `Memproses ${i + 1} / ${files.length}: ${file.name}...`;

      const siswa = allSiswa.find((s) => s.nisn === nisnFile);
      if (!siswa) {
        tidakCocok++;
        continue;
      }

      try {
        const img = await faceapi.bufferToImage(file);
        const detection = await faceapi
          .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
          .withFaceLandmarks()
          .withFaceDescriptor();

        if (!detection) {
          gagal++;
          continue;
        }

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

  // Download CSV (dari tombol di DATA maupun Rekap)
  document.getElementById('btnExportCsv').addEventListener('click', downloadCsvRekap);
  document.getElementById('btnExportCsv2').addEventListener('click', downloadCsvRekap);

  // Reset hari ini
  document.getElementById('btnClearAbsen').addEventListener('click', () => {
    if (confirm('Yakin hapus semua rekap absen hari ini?')) {
      saveAbsenHariIni([]);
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
        if (s.nisn && s.nama) {
          await saveSiswa(s);
        }
      }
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
