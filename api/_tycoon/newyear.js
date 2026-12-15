// api/_tycoon/newyear.js — Event Tahun Baru: Toko Event (bahan) -> Bengkel (slot, timer) -> Nyalakan (malam) -> Hidden Gacha.
// Aksi: 'get-newyear-state', 'buy-ny-material', 'craft-firework', 'collect-firework', 'launch-firework'.
// Dipanggil lewat router api/tycoon.js (sesi member sudah diverifikasi di router).
// Hanya named export (tanpa export default). Memakai ulang helper gacha & item dari christmas.js.
//
// State (Upstash Redis) PER EVENT: newyear:{eventId}:{memberId} ->
//   { inv: {materialId: jumlah}, ready: {tierId: jumlah}, slots: [ {tierId, readyAt} | null ], launched }
//   Karena kuncinya memuat eventId, event yang dihapus TIDAK bisa membuat pemain macet (tidak perlu reconcile).
//   Key lama newyear:{memberId} ({crafted, launched, eventId}) dimigrasi sekali: crafted -> ready[tier pertama].
// Koin event: eventcoin:{eventId}:{memberId}; koin global: coins:{memberId}.
//
// KONFIGURASI dibaca SERVER dari event di Firebase (event.newyear = { openDay, slots, materials, tiers }),
// lalu disanitasi; field yang kosong memakai default. Body request TIDAK dipercaya untuk harga/resep/pool.
import { kvGet, kvSet } from './shared.js';
import {
  EVENT_ID_RE, kvCmd, withMemberLock, loadEvent, sanitizeGachaPool, pickGachaPool, rollReward,
  resolvePoolItems, attachItemInfo, grantItemsToBackpack, restoreBackpack,
} from './christmas.js';

const MAX_DRAWS_PER_LAUNCH = 500;
const MAX_STOCK_PER_MATERIAL = 999;
const MAX_BUY_QTY = 99;
const DAY_MS = 24 * 60 * 60 * 1000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const NIGHT_START_HOUR = 18; // jendela malam: 18:00 s/d 23:59 WIB
const ID_RE = /^[a-z0-9_]{1,24}$/;

// Jam WIB dihitung dari UTC+7. JANGAN pakai new Date().getHours(): di Vercel zona waktunya UTC.
export function wibHour(now = Date.now()) { return new Date(now + WIB_OFFSET_MS).getUTCHours(); }
export function isWibNight(now = Date.now()) { return wibHour(now) >= NIGHT_START_HOUR; }

// ── Default konfigurasi (dipakai kalau admin tidak mengisi) ──
export const DEFAULT_MATERIALS = [
  { id: 'mesiu',  name: 'Bubuk Mesiu', icon: '💥', price: 10 },
  { id: 'kertas', name: 'Kertas',      icon: '📜', price: 6 },
  { id: 'sumbu',  name: 'Sumbu',       icon: '🧵', price: 4 },
];
export const DEFAULT_TIERS = [
  { id: 'kecil',  name: 'Kembang Api Kecil',  icon: '🎇', coin: 50,  minutes: 30,  draws: 1, finale: false, needs: { mesiu: 1, kertas: 1, sumbu: 1 } },
  { id: 'sedang', name: 'Kembang Api Sedang', icon: '🎆', coin: 100, minutes: 120, draws: 3, finale: false, needs: { mesiu: 2, kertas: 2, sumbu: 2 } },
  { id: 'besar',  name: 'Kembang Api Besar',  icon: '🌟', coin: 150, minutes: 360, draws: 6, finale: true,  needs: { mesiu: 3, kertas: 3, sumbu: 3 } },
];

const toArr = (x) => (Array.isArray(x) ? x : x && typeof x === 'object' ? Object.values(x) : []);
const cleanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
// strictInt: nilai tidak valid / di luar batas -> null (tidak diam-diam dijadikan 0)
const strictInt = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
const clampInt = (v, lo, hi, def) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };

export function sanitizeNyConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const seenM = new Set();
  let materials = toArr(r.materials).map((m) => ({
    id: String((m && m.id) || '').toLowerCase(), name: cleanText(m && m.name, 30),
    icon: cleanText(m && m.icon, 8) || '📦', price: strictInt(m && m.price, 0, 100000),
  })).filter((m) => ID_RE.test(m.id) && m.name && m.price !== null && !seenM.has(m.id) && seenM.add(m.id)).slice(0, 12);
  if (materials.length === 0) materials = DEFAULT_MATERIALS.map((m) => ({ ...m }));
  const matIds = new Set(materials.map((m) => m.id)); // id bahan final (admin atau default)

  const seenT = new Set();
  let tiers = toArr(r.tiers).map((t) => {
    const needs = {};
    const rawNeeds = t && t.needs && typeof t.needs === 'object' ? t.needs : {};
    for (const [k, v] of Object.entries(rawNeeds)) {
      if (matIds.has(k) && clampInt(v, 0, 99, 0) > 0) needs[k] = clampInt(v, 0, 99, 0);
    }
    return {
      id: String((t && t.id) || '').toLowerCase(), name: cleanText(t && t.name, 40), icon: cleanText(t && t.icon, 8) || '🎆',
      coin: strictInt(t && t.coin, 0, 100000), minutes: clampInt(t && t.minutes, 0, 10080, 0),
      draws: clampInt(t && t.draws, 1, 50, 1), finale: !!(t && t.finale), needs,
    };
  }).filter((t) => ID_RE.test(t.id) && t.name && t.coin !== null && !seenT.has(t.id) && seenT.add(t.id)).slice(0, 6);
  if (tiers.length === 0) tiers = DEFAULT_TIERS.map((t) => ({ ...t, needs: { ...t.needs } }));
  return { openDay: clampInt(r.openDay, 1, 90, 1), slots: clampInt(r.slots, 1, 6, 3), materials, tiers };
}

// Event Tahun Baru = punya quest penanda minigameType 'newyear-firework'.
export function isNewYearEvent(ev) {
  return toArr(ev && ev.quests).some((q) => q && q.minigameType === 'newyear-firework');
}

// Hari ke-N (WIB) sejak event terbit; hari ke-1 = hari terbitnya event.
export function wibDayIndex(now, createdAt) {
  return Math.floor((now + WIB_OFFSET_MS) / DAY_MS) - Math.floor((createdAt + WIB_OFFSET_MS) / DAY_MS) + 1;
}
function launchWindow(ev, cfg, now) {
  const createdAt = Number(ev.createdAt) || now;
  const openAt = (Math.floor((createdAt + WIB_OFFSET_MS) / DAY_MS) + (cfg.openDay - 1)) * DAY_MS - WIB_OFFSET_MS; // 00:00 WIB hari buka
  const t = Math.max(now, openAt);
  const nightStart = Math.floor((t + WIB_OFFSET_MS) / DAY_MS) * DAY_MS - WIB_OFFSET_MS + NIGHT_START_HOUR * 3600000;
  const dayOpen = now >= openAt;
  return { openAt, dayOpen, isNight: isWibNight(now), canLaunch: dayOpen && isWibNight(now), nextLaunchAt: t < nightStart ? nightStart : t };
}

// ── State ──
const normSlots = (slots, n) => {
  const a = Array.isArray(slots) ? slots.map((s) => (s && s.tierId ? { tierId: String(s.tierId), readyAt: Number(s.readyAt) || 0 } : null)) : [];
  while (a.length < n) a.push(null);
  while (a.length > n && a[a.length - 1] === null) a.pop();
  return a;
};
const numMap = (o) => { const r = {}; for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) { const n = Math.floor(Number(v)); if (n > 0) r[k] = n; } return r; };

async function loadState(eventId, memberId, cfg) {
  const saved = await kvGet(`newyear:${eventId}:${memberId}`);
  let st = saved && typeof saved === 'object'
    ? { inv: numMap(saved.inv), ready: numMap(saved.ready), slots: normSlots(saved.slots, cfg.slots), launched: Number(saved.launched) || 0 }
    : null;
  let migrated = false;
  if (!st) {
    st = { inv: {}, ready: {}, slots: normSlots([], cfg.slots), launched: 0 };
    const legacy = await kvGet(`newyear:${memberId}`); // format lama { crafted, launched, eventId }
    if (legacy && typeof legacy === 'object' && legacy.eventId === eventId && Number(legacy.crafted) > 0) {
      st.ready[cfg.tiers[0].id] = Math.floor(Number(legacy.crafted));
      st.launched = Number(legacy.launched) || 0;
      migrated = true;
    }
  }
  return { st, migrated };
}
const stateKey = (eventId, memberId) => `newyear:${eventId}:${memberId}`;
const publicState = (st) => ({ inv: st.inv, ready: st.ready, slots: st.slots, launched: st.launched });
const totalReady = (st) => Object.values(st.ready).reduce((a, n) => a + n, 0);

async function readBalance(key) {
  const raw = await kvCmd('get', key);
  const n = raw === null || raw === undefined ? 0 : Number(raw);
  return Number.isFinite(n) ? n : null; // null = format tidak dikenali
}
const ERR_COIN_FORMAT = { error: 'Format saldo koin tidak dikenali. Hubungi admin.' };

export async function handleNewYear(ctx, res) {
  const { action, memberId } = ctx;
  const body = (ctx.req && ctx.req.body) || {};
  const eventId = String(body.eventId || '');
  if (!EVENT_ID_RE.test(eventId)) return res.status(400).json({ error: 'eventId tidak valid' });

  let ev;
  try { ev = await loadEvent(eventId); } catch (e) { return res.status(502).json({ error: 'Tidak bisa membaca data event. Coba lagi.' }); }
  if (!ev) return res.status(404).json({ error: 'Event tidak ditemukan atau sudah berakhir.' });
  const cfg = sanitizeNyConfig(ev.newyear);
  const isNY = isNewYearEvent(ev);
  const coinKey = `eventcoin:${eventId}:${memberId}`;
  const sKey = stateKey(eventId, memberId);
  const finishLegacy = async (migrated) => {
    if (!migrated) return;
    try { const lg = await kvGet(`newyear:${memberId}`); if (lg && typeof lg === 'object') await kvSet(`newyear:${memberId}`, { ...lg, crafted: 0, eventId: null }); } catch (e) { /* best effort */ }
  };

  // ── Baca state (tanpa kunci) ──
  if (action === 'get-newyear-state') {
    const { st } = await loadState(eventId, memberId, cfg);
    const now = Date.now();
    const w = launchWindow(ev, cfg, now);
    const coins = await readBalance(coinKey);
    return res.status(200).json({
      success: true, isNewYear: isNY,
      config: { openDay: cfg.openDay, slots: cfg.slots, materials: cfg.materials, tiers: cfg.tiers },
      state: publicState(st), coins: coins === null ? 0 : coins,
      crafted: totalReady(st), launched: st.launched, // kompatibilitas klien lama
      isNight: w.isNight, dayOpen: w.dayOpen, canLaunch: w.canLaunch, openAt: w.openAt, nextLaunchAt: w.nextLaunchAt,
      serverNow: now,
    });
  }

  if (!isNY) return res.status(400).json({ error: 'Event ini bukan event Tahun Baru.' });

  // ── Beli bahan di Toko Event (stok unlimited, koin event) ──
  if (action === 'buy-ny-material') {
    const mat = cfg.materials.find((m) => m.id === String(body.materialId || ''));
    if (!mat) return res.status(400).json({ error: 'Bahan tidak ditemukan.' });
    const qty = strictInt(body.qty, 1, MAX_BUY_QTY);
    if (qty === null) return res.status(400).json({ error: `Jumlah harus bilangan bulat 1-${MAX_BUY_QTY}.` });
    return withMemberLock(memberId, res, async () => {
      const { st, migrated } = await loadState(eventId, memberId, cfg);
      if ((st.inv[mat.id] || 0) + qty > MAX_STOCK_PER_MATERIAL) return res.status(400).json({ error: `Stok ${mat.name} maksimal ${MAX_STOCK_PER_MATERIAL}.` });
      const cost = mat.price * qty;
      let left = null;
      if (cost > 0) {
        const balance = await readBalance(coinKey);
        if (balance === null) return res.status(500).json(ERR_COIN_FORMAT);
        if (balance < cost) return res.status(400).json({ error: 'Koin tidak cukup' });
        left = Number(await kvCmd('decrby', coinKey, cost));
        if (!(left >= 0)) { await kvCmd('incrby', coinKey, cost); return res.status(400).json({ error: 'Koin tidak cukup' }); }
      }
      st.inv[mat.id] = (st.inv[mat.id] || 0) + qty;
      if (!(await kvSet(sKey, st))) {
        if (cost > 0) await kvCmd('incrby', coinKey, cost);
        return res.status(500).json({ error: 'Gagal menyimpan. Koin dikembalikan.' });
      }
      await finishLegacy(migrated);
      return res.status(200).json({ success: true, state: publicState(st), coinsLeft: left });
    });
  }

  // ── Craft kembang api: bahan + koin event -> masuk slot, selesai setelah timer ──
  if (action === 'craft-firework') {
    const tier = cfg.tiers.find((t) => t.id === String(body.tierId || cfg.tiers[0].id));
    if (!tier) return res.status(400).json({ error: 'Jenis kembang api tidak ditemukan.' });
    return withMemberLock(memberId, res, async () => {
      const { st, migrated } = await loadState(eventId, memberId, cfg);
      const slotIdx = st.slots.findIndex((s) => !s);
      if (slotIdx < 0) return res.status(400).json({ error: 'Semua slot crafting sedang terpakai. Ambil dulu yang sudah selesai.' });
      for (const [mid, need] of Object.entries(tier.needs)) {
        if ((st.inv[mid] || 0) < need) {
          const m = cfg.materials.find((x) => x.id === mid);
          return res.status(400).json({ error: `Bahan kurang: ${m ? m.name : mid} (butuh ${need}).` });
        }
      }
      let left = null;
      if (tier.coin > 0) {
        const balance = await readBalance(coinKey);
        if (balance === null) return res.status(500).json(ERR_COIN_FORMAT);
        if (balance < tier.coin) return res.status(400).json({ error: 'Koin tidak cukup' });
        left = Number(await kvCmd('decrby', coinKey, tier.coin));
        if (!(left >= 0)) { await kvCmd('incrby', coinKey, tier.coin); return res.status(400).json({ error: 'Koin tidak cukup' }); }
      }
      const now = Date.now();
      for (const [mid, need] of Object.entries(tier.needs)) { st.inv[mid] -= need; if (st.inv[mid] <= 0) delete st.inv[mid]; }
      st.slots[slotIdx] = { tierId: tier.id, readyAt: now + tier.minutes * 60000 };
      if (!(await kvSet(sKey, st))) {
        if (tier.coin > 0) await kvCmd('incrby', coinKey, tier.coin); // gagal simpan -> koin dikembalikan (bahan belum tersimpan berkurang)
        return res.status(500).json({ error: 'Gagal menyimpan. Koin dikembalikan.' });
      }
      await finishLegacy(migrated);
      return res.status(200).json({ success: true, slot: slotIdx, readyAt: st.slots[slotIdx].readyAt, state: publicState(st), coinsLeft: left, serverNow: now });
    });
  }

  // ── Ambil kembang api yang timernya sudah habis (semua slot, atau satu slot) ──
  if (action === 'collect-firework') {
    return withMemberLock(memberId, res, async () => {
      const { st, migrated } = await loadState(eventId, memberId, cfg);
      const now = Date.now();
      const only = body.slot === undefined || body.slot === null ? -1 : clampInt(body.slot, 0, 5, -1);
      let collected = 0;
      st.slots = st.slots.map((s, i) => {
        if (!s || (only >= 0 && i !== only) || s.readyAt > now) return s;
        if (!cfg.tiers.some((t) => t.id === s.tierId)) return null; // jenis sudah dihapus admin: slot dibebaskan
        st.ready[s.tierId] = (st.ready[s.tierId] || 0) + 1; collected++;
        return null;
      });
      if (collected === 0) return res.status(400).json({ error: 'Belum ada kembang api yang selesai.' });
      if (!(await kvSet(sKey, st))) return res.status(500).json({ error: 'Gagal menyimpan. Coba lagi.' });
      await finishLegacy(migrated);
      return res.status(200).json({ success: true, collected, state: publicState(st), serverNow: now });
    });
  }

  // ── Nyalakan (hanya hari buka + malam 18:00-23:59 WIB) -> N undian per kembang api sesuai jenis ──
  if (action === 'launch-firework') {
    return withMemberLock(memberId, res, async () => {
      const now = Date.now();
      const w = launchWindow(ev, cfg, now);
      if (!w.dayOpen) return res.status(400).json({ error: `Kembang api baru bisa dinyalakan mulai hari ke-${cfg.openDay} sejak event terbit.` });
      if (!w.isNight) return res.status(400).json({ error: 'Hanya bisa dinyalakan di malam hari (18:00 - 23:59 WIB)' });
      const { st, migrated } = await loadState(eventId, memberId, cfg);
      if (!(totalReady(st) > 0)) return res.status(400).json({ error: 'Belum ada kembang api siap nyala.' });

      const pool0 = sanitizeGachaPool(pickGachaPool(ev)); // sumber tepercaya; body.gachaPool diabaikan
      const resolved = await resolvePoolItems(pool0);
      const pool = resolved.pool, shopItems = resolved.shopItems;
      if (pool.length === 0) return res.status(400).json({ error: 'Event ini belum punya hadiah gacha.' });

      // pilih kembang api yang dinyalakan (semua jenis, atau satu jenis) dalam batas undian per aksi
      const onlyTier = body.tierId ? String(body.tierId) : '';
      const used = {}; let draws = 0, finale = false;
      for (const t of cfg.tiers) {
        if (onlyTier && t.id !== onlyTier) continue;
        for (let i = 0; i < (st.ready[t.id] || 0); i++) {
          if (draws + t.draws > MAX_DRAWS_PER_LAUNCH) break;
          used[t.id] = (used[t.id] || 0) + 1; draws += t.draws; if (t.finale) finale = true;
        }
      }
      // jenis yang sudah dihapus admin tetap bisa dinyalakan sebagai 1 undian
      if (!onlyTier) for (const [tid, n] of Object.entries(st.ready)) {
        if (cfg.tiers.some((t) => t.id === tid)) continue;
        const take = Math.min(n, MAX_DRAWS_PER_LAUNCH - draws);
        if (take > 0) { used[tid] = take; draws += take; }
      }
      const fired = Object.values(used).reduce((a, n) => a + n, 0);
      if (fired === 0) return res.status(400).json({ error: 'Tidak ada kembang api yang bisa dinyalakan.' });

      const rewards = [];
      for (let i = 0; i < draws; i++) rewards.push(attachItemInfo(rollReward(pool, ev.coinName), shopItems));

      const evSum = rewards.filter((r) => r.type === 'eventcoin').reduce((a, r) => a + r.amount, 0);
      const glSum = rewards.filter((r) => r.type === 'globalcoin').reduce((a, r) => a + r.amount, 0);
      const glKey = `coins:${memberId}`;
      for (const [sum, key] of [[evSum, coinKey], [glSum, glKey]]) { // pastikan format saldo terbaca SEBELUM mengubah apa pun
        if (sum > 0 && (await readBalance(key)) === null) return res.status(500).json(ERR_COIN_FORMAT);
      }

      const before = { inv: { ...st.inv }, ready: { ...st.ready }, slots: st.slots.map((s) => (s ? { ...s } : null)), launched: st.launched };
      for (const [tid, n] of Object.entries(used)) { st.ready[tid] -= n; if (st.ready[tid] <= 0) delete st.ready[tid]; }
      st.launched += fired;
      if (!(await kvSet(sKey, st))) return res.status(500).json({ error: 'Gagal menyimpan. Coba lagi.' });
      const credited = []; let backpackBefore = null;
      try {
        backpackBefore = await grantItemsToBackpack(memberId, rewards, shopItems); // item hadiah -> backpack
        const balances = {};
        if (evSum > 0) { balances.eventcoin = Number(await kvCmd('incrby', coinKey, evSum)); credited.push([coinKey, evSum]); }
        if (glSum > 0) { balances.globalcoin = Number(await kvCmd('incrby', glKey, glSum)); credited.push([glKey, glSum]); }
        await finishLegacy(migrated);
        return res.status(200).json({ success: true, rewards, fired, finale, launched: st.launched, state: publicState(st), balances });
      } catch (e) {
        for (const [k, a] of credited) { try { await kvCmd('decrby', k, a); } catch (e2) { /* best effort */ } }
        await restoreBackpack(memberId, backpackBefore);
        await kvSet(sKey, before);
        return res.status(500).json({ error: 'Gagal memberikan hadiah. Coba lagi.' });
      }
    });
  }

  return res.status(400).json({ error: 'Action tidak dikenali' });
}
