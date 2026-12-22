import { useEffect, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { useLoaderData, useSubmit, useActionData, useNavigation } from "react-router";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  Text,
  Button,
  Banner,
  TextField,
  Checkbox,
  InlineStack,
  Badge,
  Divider,
  Box,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";

// ============================================================
// AFHAALDAGEN BEHEER
//
// Checkout'taki pickup takviminde (extensions/delivery-tracker/Checkout.jsx)
// hangi günlerin seçilebileceğini yönetir. Ayarlar shop metafield'ında
// (pickup_settings.config, json) tutulur; extension bunu appMetafields ile okur.
// Geçmiş günler her zaman kapalıdır.
// ============================================================

const METAFIELD_NAMESPACE = "pickup_settings";
const METAFIELD_KEY = "config";

export interface ClosedPeriod {
  id: string;
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD (dahil)
  note: string;
}

export interface PickupConfig {
  closedWeekdays: number[]; // 0 = zondag ... 6 = zaterdag
  minDaysAhead: number; // 0 = vandaag, 1 = morgen
  maxDaysAhead: number;
  cutoffTime: string; // "HH:MM" of "" (uit). Na dit tijdstip schuift de eerste dag 1 dag op.
  closedPeriods: ClosedPeriod[];
}

const DEFAULT_CONFIG: PickupConfig = {
  closedWeekdays: [0, 6],
  minDaysAhead: 1,
  maxDaysAhead: 30,
  cutoffTime: "",
  closedPeriods: [],
};

// Maandag eerst tonen
const WEEKDAYS: { day: number; label: string }[] = [
  { day: 1, label: "Maandag" },
  { day: 2, label: "Dinsdag" },
  { day: 3, label: "Woensdag" },
  { day: 4, label: "Donderdag" },
  { day: 5, label: "Vrijdag" },
  { day: 6, label: "Zaterdag" },
  { day: 0, label: "Zondag" },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function clampInt(value: unknown, min: number, max: number, fallback: number) {
  const n = parseInt(String(value), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeConfig(raw: any): PickupConfig {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const closedWeekdays = Array.isArray(cfg.closedWeekdays)
    ? [...new Set<number>(cfg.closedWeekdays.map(Number).filter((d: number) => d >= 0 && d <= 6))]
    : DEFAULT_CONFIG.closedWeekdays;
  const minDaysAhead = clampInt(cfg.minDaysAhead, 0, 60, DEFAULT_CONFIG.minDaysAhead);
  const maxDaysAhead = clampInt(cfg.maxDaysAhead, 1, 365, DEFAULT_CONFIG.maxDaysAhead);
  const cutoffTime =
    typeof cfg.cutoffTime === "string" && TIME_RE.test(cfg.cutoffTime) ? cfg.cutoffTime : "";
  const closedPeriods: ClosedPeriod[] = Array.isArray(cfg.closedPeriods)
    ? cfg.closedPeriods
        .filter((p: any) => p && DATE_RE.test(p.from) && DATE_RE.test(p.to))
        .map((p: any) => {
          const [from, to] = p.from <= p.to ? [p.from, p.to] : [p.to, p.from];
          return {
            id: String(p.id || `${from}_${to}_${Math.random().toString(36).slice(2, 8)}`),
            from,
            to,
            note: String(p.note || "").slice(0, 100),
          };
        })
        .sort((a: ClosedPeriod, b: ClosedPeriod) => a.from.localeCompare(b.from))
    : [];
  return {
    closedWeekdays,
    minDaysAhead,
    maxDaysAhead: Math.max(maxDaysAhead, minDaysAhead),
    cutoffTime,
    closedPeriods,
  };
}

// ---- Tarih yardımcıları (UTC ile, saat dilimi kaymasını önler) ----
function parseDate(s: string) {
  return new Date(`${s}T00:00:00Z`);
}
function fmt(d: Date) {
  return d.toISOString().slice(0, 10);
}
function addDaysStr(s: string, days: number) {
  const d = parseDate(s);
  d.setUTCDate(d.getUTCDate() + days);
  return fmt(d);
}
function todayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function isoWeek(s: string) {
  const d = parseDate(s);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}
function weekBounds(s: string) {
  const day = parseDate(s).getUTCDay() || 7; // ma=1 ... zo=7
  const monday = addDaysStr(s, 1 - day);
  return { from: monday, to: addDaysStr(monday, 6) };
}
function displayDate(s: string) {
  return parseDate(s).toLocaleDateString("nl-NL", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

// ============================================================
// LOADER
// ============================================================
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  let config: PickupConfig = { ...DEFAULT_CONFIG };

  try {
    const response = await admin.graphql(
      `#graphql
        query PickupConfig($namespace: String!, $key: String!) {
          shop {
            metafield(namespace: $namespace, key: $key) { value }
          }
        }
      `,
      { variables: { namespace: METAFIELD_NAMESPACE, key: METAFIELD_KEY } },
    );
    const data = await response.json();
    const value = data.data?.shop?.metafield?.value;
    if (value) config = sanitizeConfig(JSON.parse(value));
  } catch {
    // Hata olursa default değerlerle devam et
  }

  return { config };
};

// ============================================================
// ACTION
// ============================================================
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  if (intent !== "save") {
    return { success: false, message: "Onbekende actie." };
  }

  let config: PickupConfig;
  try {
    config = sanitizeConfig(JSON.parse(String(formData.get("config") || "{}")));
  } catch {
    return { success: false, message: "Ongeldige instellingen." };
  }

  if (config.closedWeekdays.length >= 7) {
    return { success: false, message: "Er moet minstens één weekdag open zijn." };
  }

  try {
    const shopResponse = await admin.graphql(`#graphql
      query { shop { id } }
    `);
    const shopData = await shopResponse.json();
    const shopId = shopData.data.shop.id;

    const response = await admin.graphql(
      `#graphql
        mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id }
            userErrors { field message }
          }
        }
      `,
      {
        variables: {
          metafields: [
            {
              namespace: METAFIELD_NAMESPACE,
              key: METAFIELD_KEY,
              type: "json",
              value: JSON.stringify(config),
              ownerId: shopId,
            },
          ],
        },
      },
    );
    const result = await response.json();
    const errors = result.data?.metafieldsSet?.userErrors;
    if (errors && errors.length > 0) {
      return { success: false, message: "Fout: " + errors[0].message };
    }
    return { success: true, message: "Afhaaldagen opgeslagen!", config };
  } catch (error: any) {
    return { success: false, message: "Fout: " + (error?.message || String(error)) };
  }
};

// ============================================================
// UI
// ============================================================
export default function PickupDatesPage() {
  const { config: initialConfig } = useLoaderData<typeof loader>();
  const actionData = useActionData<{ success: boolean; message: string; config?: PickupConfig }>();
  const submit = useSubmit();
  const navigation = useNavigation();
  const saving = navigation.state === "submitting";

  const [config, setConfig] = useState<PickupConfig>(initialConfig);

  // Algemene instellingen (velden als tekst)
  const [minDays, setMinDays] = useState(String(initialConfig.minDaysAhead));
  const [maxDays, setMaxDays] = useState(String(initialConfig.maxDaysAhead));
  const [cutoff, setCutoff] = useState(initialConfig.cutoffTime);
  const [weekdays, setWeekdays] = useState<number[]>(initialConfig.closedWeekdays);

  // Nieuwe periode
  const [newFrom, setNewFrom] = useState("");
  const [newTo, setNewTo] = useState("");
  const [newNote, setNewNote] = useState("");
  const [weekDate, setWeekDate] = useState("");
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (actionData?.success && actionData.config) setConfig(actionData.config);
  }, [actionData]);

  const today = todayStr();

  const persist = (next: PickupConfig) => {
    setConfig(next);
    const fd = new FormData();
    fd.append("intent", "save");
    fd.append("config", JSON.stringify(next));
    submit(fd, { method: "post" });
  };

  const handleSaveGeneral = () => {
    setFormError("");
    if (cutoff && !TIME_RE.test(cutoff)) {
      setFormError("Besteltijd moet het formaat UU:MM hebben, bijv. 14:00.");
      return;
    }
    if (weekdays.length >= 7) {
      setFormError("Er moet minstens één weekdag open zijn.");
      return;
    }
    persist(
      sanitizeConfig({
        ...config,
        closedWeekdays: weekdays,
        minDaysAhead: minDays,
        maxDaysAhead: maxDays,
        cutoffTime: cutoff,
      }),
    );
  };

  const addPeriod = (from: string, to: string, note: string) => {
    setFormError("");
    if (!DATE_RE.test(from)) {
      setFormError("Kies een geldige startdatum.");
      return;
    }
    const end = DATE_RE.test(to) ? to : from;
    persist(
      sanitizeConfig({
        ...config,
        closedPeriods: [...config.closedPeriods, { id: "", from, to: end, note }],
      }),
    );
    setNewFrom("");
    setNewTo("");
    setNewNote("");
    setWeekDate("");
  };

  const handleCloseWeek = () => {
    if (!DATE_RE.test(weekDate)) {
      setFormError("Kies een datum binnen de week die u wilt sluiten.");
      return;
    }
    const { from, to } = weekBounds(weekDate);
    addPeriod(from, to, newNote || `Week ${isoWeek(from)} gesloten`);
  };

  const removePeriod = (id: string) => {
    persist({ ...config, closedPeriods: config.closedPeriods.filter((p) => p.id !== id) });
  };

  const removeExpired = () => {
    persist({ ...config, closedPeriods: config.closedPeriods.filter((p) => p.to >= today) });
  };

  const toggleWeekday = (day: number, open: boolean) => {
    setWeekdays((prev) => (open ? prev.filter((d) => d !== day) : [...prev, day]));
  };

  const activePeriods = config.closedPeriods.filter((p) => p.to >= today);
  const expiredPeriods = config.closedPeriods.filter((p) => p.to < today);

  return (
    <Page
      title="Afhaaldagen Beheer"
      subtitle="Bepaal welke afhaaldatums klanten in de checkout kunnen kiezen"
      backAction={{ content: "Instellingen", url: "/app" }}
    >
      <Layout>
        {(actionData?.message || formError) && (
          <Layout.Section>
            <Banner tone={formError ? "critical" : actionData?.success ? "success" : "critical"}>
              <p>{formError || actionData?.message}</p>
            </Banner>
          </Layout.Section>
        )}

        {/* Gesloten periodes */}
        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2">
                Gesloten dagen en periodes
              </Text>
              <Text as="p" tone="subdued">
                Op deze dagen kan er niet afgehaald worden. Ze worden in de checkout grijs
                weergegeven en zijn niet selecteerbaar. Verwijder een periode om de dagen weer
                te openen.
              </Text>

              {activePeriods.length === 0 ? (
                <Text as="p" tone="subdued">
                  Geen gesloten periodes ingesteld.
                </Text>
              ) : (
                <BlockStack gap="200">
                  {activePeriods.map((p) => (
                    <Box
                      key={p.id}
                      padding="300"
                      background="bg-surface-secondary"
                      borderRadius="200"
                    >
                      <InlineStack align="space-between" blockAlign="center" gap="300">
                        <BlockStack gap="100">
                          <InlineStack gap="200" blockAlign="center">
                            <Text as="span" fontWeight="semibold">
                              {p.from === p.to
                                ? displayDate(p.from)
                                : `${displayDate(p.from)} t/m ${displayDate(p.to)}`}
                            </Text>
                            {p.from <= today && <Badge tone="attention">Nu gesloten</Badge>}
                          </InlineStack>
                          {p.note && (
                            <Text as="span" tone="subdued">
                              {p.note}
                            </Text>
                          )}
                        </BlockStack>
                        <Button
                          tone="critical"
                          variant="plain"
                          onClick={() => removePeriod(p.id)}
                          disabled={saving}
                        >
                          Heropenen
                        </Button>
                      </InlineStack>
                    </Box>
                  ))}
                </BlockStack>
              )}

              {expiredPeriods.length > 0 && (
                <InlineStack align="space-between" blockAlign="center">
                  <Text as="span" tone="subdued">
                    {expiredPeriods.length} verlopen periode(s) (niet meer van invloed)
                  </Text>
                  <Button variant="plain" onClick={removeExpired} disabled={saving}>
                    Verlopen periodes opruimen
                  </Button>
                </InlineStack>
              )}

              <Divider />

              <Text variant="headingSm" as="h3">
                Dag of periode sluiten
              </Text>
              <InlineStack gap="300" wrap>
                <Box minWidth="180px">
                  <TextField
                    label="Van"
                    type="date"
                    value={newFrom}
                    onChange={setNewFrom}
                    min={today}
                    autoComplete="off"
                  />
                </Box>
                <Box minWidth="180px">
                  <TextField
                    label="Tot en met (optioneel)"
                    type="date"
                    value={newTo}
                    onChange={setNewTo}
                    min={newFrom || today}
                    autoComplete="off"
                    helpText="Leeg laten voor één dag"
                  />
                </Box>
                <Box minWidth="240px">
                  <TextField
                    label="Notitie (optioneel)"
                    value={newNote}
                    onChange={setNewNote}
                    autoComplete="off"
                    placeholder="bijv. Kerstvakantie"
                  />
                </Box>
              </InlineStack>
              <InlineStack>
                <Button
                  variant="primary"
                  onClick={() => addPeriod(newFrom, newTo, newNote)}
                  loading={saving}
                >
                  Sluiten
                </Button>
              </InlineStack>

              <Divider />

              <Text variant="headingSm" as="h3">
                Hele week sluiten
              </Text>
              <InlineStack gap="300" blockAlign="end" wrap>
                <Box minWidth="180px">
                  <TextField
                    label="Een dag in de week"
                    type="date"
                    value={weekDate}
                    onChange={setWeekDate}
                    min={today}
                    autoComplete="off"
                    helpText={
                      DATE_RE.test(weekDate)
                        ? `Week ${isoWeek(weekDate)}: ${displayDate(weekBounds(weekDate).from)} t/m ${displayDate(weekBounds(weekDate).to)}`
                        : "Maandag t/m zondag van deze week wordt gesloten"
                    }
                  />
                </Box>
                <Button onClick={handleCloseWeek} loading={saving}>
                  Week sluiten
                </Button>
              </InlineStack>
            </BlockStack>
          </Card>
        </Layout.Section>

        {/* Algemene instellingen */}
        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2">
                Algemene instellingen
              </Text>

              <BlockStack gap="200">
                <Text variant="headingSm" as="h3">
                  Afhaaldagen per week
                </Text>
                <InlineStack gap="400" wrap>
                  {WEEKDAYS.map(({ day, label }) => (
                    <Checkbox
                      key={day}
                      label={label}
                      checked={!weekdays.includes(day)}
                      onChange={(open) => toggleWeekday(day, open)}
                    />
                  ))}
                </InlineStack>
                <Text as="p" tone="subdued">
                  Aangevinkte dagen zijn open voor afhalen.
                </Text>
              </BlockStack>

              <Divider />

              <InlineStack gap="400" wrap>
                <Box minWidth="200px">
                  <TextField
                    label="Eerste afhaaldag (dagen vooruit)"
                    type="number"
                    value={minDays}
                    onChange={setMinDays}
                    min={0}
                    max={60}
                    autoComplete="off"
                    helpText="0 = vandaag, 1 = morgen"
                  />
                </Box>
                <Box minWidth="200px">
                  <TextField
                    label="Maximaal vooruit (dagen)"
                    type="number"
                    value={maxDays}
                    onChange={setMaxDays}
                    min={1}
                    max={365}
                    autoComplete="off"
                    helpText="Hoe ver vooruit klanten kunnen kiezen"
                  />
                </Box>
                <Box minWidth="200px">
                  <TextField
                    label="Besteltijd (optioneel)"
                    type="time"
                    value={cutoff}
                    onChange={setCutoff}
                    autoComplete="off"
                    helpText="Na dit tijdstip schuift de eerste afhaaldag één dag op. Leeg = uit."
                  />
                </Box>
              </InlineStack>

              <InlineStack>
                <Button variant="primary" onClick={handleSaveGeneral} loading={saving}>
                  Instellingen opslaan
                </Button>
              </InlineStack>
            </BlockStack>
          </Card>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
