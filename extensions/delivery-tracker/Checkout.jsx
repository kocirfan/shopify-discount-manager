// ============================================================
// DELIVERY TRACKER — CHECKOUT UI (Preact + Polaris web components, 2026-07)
//
// Pickup seçildiğinde:
//  - "2% extra korting voor afhalen" bilgisi + afhaaldatum seçici gösterilir
//  - cart attribute `selected_delivery_type` = "pickup" | "shipping" yazılır
//    (pickup-order-discount function'ı teslimat seçimi yoksa bunu kullanır)
//  - seçilen tarih `pickup_delivery_date` attribute'üne yazılır
//  - seçilebilir günler admin > Afhaaldagen (shop metafield pickup_settings.config) ile yönetilir
//
// 2025-10 öncesi `extension()` / `root.createComponent` API'si kaldırıldığı için
// bu sürüme taşındı; davranış aynıdır.
// ============================================================

import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

export default async () => {
  render(<Extension />, document.body);
};

// Yerel saatle YYYY-MM-DD
function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

// ---- Afhaaldagen ayarları (admin: /app/pickup-dates, shop metafield pickup_settings.config) ----
const DEFAULT_PICKUP_CONFIG = {
  closedWeekdays: [0, 6], // 0 = pazar, 6 = cumartesi
  minDaysAhead: 1,
  maxDaysAhead: 30,
  cutoffTime: '',
  closedPeriods: [],
};
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readPickupConfig(entries) {
  const entry = (entries || []).find(
    (e) => e?.metafield?.namespace === 'pickup_settings' && e?.metafield?.key === 'config',
  );
  if (!entry) return DEFAULT_PICKUP_CONFIG;
  try {
    const raw = entry.metafield.value;
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw || {};
    const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
    const closedWeekdays = Array.isArray(cfg.closedWeekdays)
      ? cfg.closedWeekdays.map(Number).filter((d) => d >= 0 && d <= 6)
      : DEFAULT_PICKUP_CONFIG.closedWeekdays;
    return {
      // Tüm günler kapalıysa güvenli varsayılana dön
      closedWeekdays: closedWeekdays.length >= 7 ? DEFAULT_PICKUP_CONFIG.closedWeekdays : closedWeekdays,
      minDaysAhead: Math.max(0, num(cfg.minDaysAhead, DEFAULT_PICKUP_CONFIG.minDaysAhead)),
      maxDaysAhead: Math.max(1, num(cfg.maxDaysAhead, DEFAULT_PICKUP_CONFIG.maxDaysAhead)),
      cutoffTime: typeof cfg.cutoffTime === 'string' ? cfg.cutoffTime : '',
      closedPeriods: Array.isArray(cfg.closedPeriods)
        ? cfg.closedPeriods.filter((p) => p && DATE_RE.test(p.from) && DATE_RE.test(p.to))
        : [],
    };
  } catch {
    return DEFAULT_PICKUP_CONFIG;
  }
}

// Besteltijd geçildiyse ilk gün 1 gün kayar
function isPastCutoff(now, cutoffTime) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(cutoffTime || '');
  if (!m) return false;
  return now.getHours() * 60 + now.getMinutes() >= Number(m[1]) * 60 + Number(m[2]);
}

function computeAvailability(config, now) {
  const minDays = config.minDaysAhead + (isPastCutoff(now, config.cutoffTime) ? 1 : 0);
  const firstDate = addDays(now, minDays);
  const lastDate = addDays(now, Math.max(config.maxDaysAhead, minDays));
  const first = formatDate(firstDate);
  const last = formatDate(lastDate);

  const isClosed = (date) => {
    const s = formatDate(date);
    if (s < first || s > last) return true;
    if (config.closedWeekdays.includes(date.getDay())) return true;
    return config.closedPeriods.some((p) => s >= p.from && s <= p.to);
  };

  // İlk seçilebilir gün
  let firstAvailable = null;
  for (let d = new Date(firstDate); formatDate(d) <= last; d = addDays(d, 1)) {
    if (!isClosed(d)) {
      firstAvailable = formatDate(d);
      break;
    }
  }

  const disallow = [
    `--${formatDate(addDays(firstDate, -1))}`,
    `${formatDate(addDays(lastDate, 1))}--`,
    ...config.closedPeriods
      .filter((p) => p.to >= first && p.from <= last)
      .map((p) => (p.from === p.to ? p.from : `${p.from}--${p.to}`)),
  ].join(',');

  const disallowDays = config.closedWeekdays.map((d) => WEEKDAY_NAMES[d]).join(',');

  return { disallow, disallowDays, firstAvailable, isClosed: (s) => isClosed(new Date(`${s}T12:00:00`)) };
}

function isPickupSelected(groups) {
  const firstGroup = groups?.[0];
  const selected = firstGroup?.selectedDeliveryOption;
  if (!selected) return false;

  const fullOption = (firstGroup.deliveryOptions || []).find(
    (opt) => opt.handle === selected.handle,
  );
  const type = String(fullOption?.type || '').toLowerCase();
  if (type) return type === 'pickup';

  const title = String(fullOption?.title || selected.title || '').toLowerCase();
  const handle = String(fullOption?.handle || selected.handle || '').toLowerCase();
  return ['pickup', 'terheijdenseweg', 'afhalen'].some(
    (k) => title.includes(k) || handle.includes(k),
  );
}

function Extension() {
  // Signal: değer değiştikçe bileşen yeniden render edilir
  const isPickup = isPickupSelected(shopify.deliveryGroups.value);

  const config = readPickupConfig(shopify.appMetafields.value);
  const availability = computeAvailability(config, new Date());

  const [selectedDate, setSelectedDate] = useState(availability.firstAvailable || '');
  const lastDeliveryType = useRef(null);
  const lastSavedDate = useRef(null);
  const debounceTimer = useRef(null);

  // Yalnızca değer değişince attribute yaz — sonsuz döngüyü önler
  useEffect(() => {
    const deliveryType = isPickup ? 'pickup' : 'shipping';
    if (deliveryType === lastDeliveryType.current) return;
    lastDeliveryType.current = deliveryType;
    shopify.applyAttributeChange({
      type: 'updateAttribute',
      key: 'selected_delivery_type',
      value: deliveryType,
    });
  }, [isPickup]);

  useEffect(() => () => clearTimeout(debounceTimer.current), []);

  // Ayarlar sonradan yüklenirse / seçili gün kapandıysa ilk açık güne kaydır
  useEffect(() => {
    if (!selectedDate || availability.isClosed(selectedDate)) {
      setSelectedDate(availability.firstAvailable || '');
    }
  }, [availability.firstAvailable, availability.disallow, availability.disallowDays]);

  function handleDateChange(event) {
    const date = event.currentTarget.value;
    setSelectedDate(date);
    if (!date || date === lastSavedDate.current) return;
    clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      lastSavedDate.current = date;
      shopify.applyAttributeChange({
        type: 'updateAttribute',
        key: 'pickup_delivery_date',
        value: date,
      });
    }, 1500);
  }

  if (!isPickup) return null;

  return (
    <s-stack gap="base">
      <s-banner tone="success" heading="Pickup Korting!" />
      <s-text type="strong">2% extra korting voor afhalen!</s-text>
      <s-heading>Afhaaldatum</s-heading>
      <s-text color="subdued">Selecteer uw gewenste afhaaldatum</s-text>
      {availability.firstAvailable ? (
        <s-date-picker
          type="single"
          value={selectedDate}
          onChange={handleDateChange}
          disallow={availability.disallow}
          disallowDays={availability.disallowDays}
        />
      ) : (
        <s-banner tone="warning" heading="Momenteel geen afhaaldatums beschikbaar" />
      )}
    </s-stack>
  );
}
