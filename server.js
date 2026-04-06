/**
 * USPTO TSDR Proxy Server
 * -----------------------
 * Sits between the suspension chain tool (browser) and the USPTO TSDR API.
 * Handles authentication, XML parsing, and CORS so the browser tool can
 * fetch live trademark data with a simple JSON call.
 *
 * Setup:
 *   1. npm install express axios xml2js node-cache cors dotenv
 *   2. Create a .env file with your TSDR_API_KEY (see below)
 *   3. node server.js
 *
 * Get a free API key at: https://account.uspto.gov/api-manager/
 *   (Sign in with your USPTO.gov account → select TSDR API → Request key)
 *
 * ODP migration note (April 2026):
 *   The USPTO Open Data Portal (data.uspto.gov) is the new home for USPTO
 *   developer resources. The TSDR case-status API endpoint (tsdrapi.uspto.gov)
 *   remains active as of April 2026. If it is decommissioned and a new ODP
 *   endpoint is published, update TSDR_BASE below accordingly.
 *   Monitor: https://data.uspto.gov/apis/getting-started
 */

require("dotenv").config();
const express  = require("express");
const axios    = require("axios");
const xml2js   = require("xml2js");
const NodeCache= require("node-cache");
const cors     = require("cors");

const app   = express();
const cache = new NodeCache({ stdTTL: 300 }); // cache results for 5 minutes

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT        = process.env.PORT || 3001;
const TSDR_KEY    = process.env.TSDR_API_KEY || "";
const TSDR_BASE   = "https://tsdrapi.uspto.gov/ts/cd/casestatus";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*"; // lock this down in production

// ─── Middleware ────────────────────────────────────────────────────────────────

app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

// ─── Helper: parse TSDR XML into a clean JSON object ─────────────────────────

async function parseTsdrXml(xmlString) {
  const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: false });
  const raw = await parser.parseStringPromise(xmlString);

  // Navigate the ST.96 XML structure
  const body    = raw?.["ns2:TrademarkTransactionBody"]
               || raw?.TrademarkTransactionBody;
  const txData  = body?.TransactionContentBag?.TransactionData;
  const tm      = txData?.TrademarkBag?.Trademark;

  if (!tm) throw new Error("Unexpected TSDR XML structure");

  const ns1 = tm["$"] || {};

  // Core fields
  const serialNum   = tm.ApplicationNumber?.ApplicationNumberText?._
                   || tm.ApplicationNumber?.ApplicationNumberText
                   || "Unknown";
  const markVerbal  = tm.MarkRepresentation?.MarkReproduction?.WordMarkSpecification?.MarkVerbalElementText;
  const markName    = (typeof markVerbal === "string" ? markVerbal : markVerbal?._) || "Unknown";
  const statusCode  = tm.NationalTrademarkInformation?.MarkCurrentStatusCode || "";
  const statusDate  = tm.NationalTrademarkInformation?.MarkCurrentStatusDate || "";
  const statusDesc  = tm.NationalTrademarkInformation?.MarkCurrentStatusExternalDescriptionText || "";
  const filingDate  = tm.ApplicationDate || "";
  const regNumber   = tm.NationalTrademarkInformation?.NationalApplicationDetails?.ApplicationFiledDate
                   || tm.RegistrationNumber || "";
  const intlClasses = [];
  const gsBag = tm.GoodsServicesBag?.GoodsServices;
  if (gsBag) {
    const items = Array.isArray(gsBag) ? gsBag : [gsBag];
    items.forEach(gs => {
      const cls = gs.ClassificationBag?.Classification;
      if (cls) {
        const clsList = Array.isArray(cls) ? cls : [cls];
        clsList.forEach(c => {
          const num = c.NationalClass || c.InternationalClassNumber;
          if (num && !intlClasses.includes(num)) intlClasses.push(num);
        });
      }
    });
  }

  // Owner
  const ownerBag = tm.ApplicantBag?.Applicant;
  const owner = ownerBag
    ? (Array.isArray(ownerBag) ? ownerBag[0] : ownerBag)
        ?.ApplicantAddressBag?.ApplicantAddress?.NameAddress?.OrganizationName?.OrganizationStandardName
        || "Unknown"
    : "Unknown";

  // Attorney
  const attorney = tm.NationalRepresentativeBag?.NationalRepresentative?.RepresentativeAddressBag
    ?.RepresentativeAddress?.NameAddress?.PersonName?.PersonFullName || null;

  // Prosecution history — look for suspension entries
  const histBag = tm.ProsecutionHistoryDataBag?.ProsecutionHistoryData;
  const history = [];
  if (histBag) {
    const items = Array.isArray(histBag) ? histBag : [histBag];
    items.forEach(h => {
      history.push({
        date:        h.ProsecutionHistoryDate || "",
        description: h.DescriptionText || "",
      });
    });
  }

  // Find suspension entries and any cited serial numbers mentioned in history
  const suspensionEvents = history.filter(h =>
    /suspend/i.test(h.description) || /citation/i.test(h.description)
  );

  // Attempt to extract cited serial numbers from suspension notices
  const citedSerials = [];
  suspensionEvents.forEach(ev => {
    const matches = ev.description.match(/\b\d{8}\b/g);
    if (matches) matches.forEach(m => { if (!citedSerials.includes(m)) citedSerials.push(m); });
  });

  // Map status code to simplified status
  const statusMap = status => {
    const s = String(status).toLowerCase();
    if (s.includes("600") || s.includes("regist"))  return "registered";
    if (s.includes("abandon"))                        return "abandoned";
    if (s.includes("suspend"))                        return "suspended";
    if (s.includes("700") || s.includes("cancel"))   return "abandoned";
    return "active";
  };

  return {
    serialNumber:      serialNum,
    markName,
    status:            statusMap(statusDesc),
    statusCode,
    statusDescription: statusDesc,
    statusDate,
    filingDate,
    registrationNumber: regNumber,
    internationalClasses: intlClasses,
    owner:             typeof owner === "string" ? owner : "Unknown",
    attorney,
    suspensionHistory: suspensionEvents,
    citedSerials,      // serial numbers extracted from suspension notices
    prosecutionHistory: history.slice(0, 20), // last 20 events
    tsdrUrl: `https://tsdr.uspto.gov/#caseNumber=${serialNum}&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch`,
  };
}

// ─── Route: GET /trademark/:serial ───────────────────────────────────────────

app.get("/trademark/:serial", async (req, res) => {
  const serial = req.params.serial.replace(/\D/g, ""); // digits only

  if (serial.length < 7 || serial.length > 9) {
    return res.status(400).json({ error: "Serial number must be 7–9 digits." });
  }

  // Check cache first
  const cached = cache.get(serial);
  if (cached) return res.json({ ...cached, cached: true });

  try {
    const url = `${TSDR_BASE}/sn${serial}/info.xml`;
    const headers = { "USPTO-API-KEY": TSDR_KEY };

    const response = await axios.get(url, {
      headers,
      timeout: 10000,
      responseType: "text",
    });

    const data = await parseTsdrXml(response.data);
    cache.set(serial, data);
    res.json(data);

  } catch (err) {
    const status = err.response?.status;
    if (status === 404) return res.status(404).json({ error: "Application not found." });
    if (status === 401) return res.status(401).json({ error: "Invalid or missing TSDR API key." });
    if (status === 429) return res.status(429).json({ error: "TSDR rate limit reached. Please wait a moment." });
    console.error("TSDR fetch error:", err.message);
    res.status(500).json({ error: "Failed to fetch USPTO data.", detail: err.message });
  }
});

// ─── Route: GET /trademark/:serial/history ────────────────────────────────────
// Returns the full prosecution history for a serial number

app.get("/trademark/:serial/history", async (req, res) => {
  const serial = req.params.serial.replace(/\D/g, "");
  const cacheKey = `hist_${serial}`;
  const cached = cache.get(cacheKey);
  if (cached) return res.json({ history: cached, cached: true });

  try {
    const url = `${TSDR_BASE}/sn${serial}/info.xml`;
    const response = await axios.get(url, {
      headers: { "USPTO-API-KEY": TSDR_KEY },
      timeout: 10000,
      responseType: "text",
    });
    const data = await parseTsdrXml(response.data);
    cache.set(cacheKey, data.prosecutionHistory);
    res.json({ history: data.prosecutionHistory });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Route: GET /health ───────────────────────────────────────────────────────

app.get("/health", (_, res) => res.json({ ok: true, keyConfigured: !!TSDR_KEY }));

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`TSDR proxy running on http://localhost:${PORT}`);
  console.log(`API key configured: ${!!TSDR_KEY}`);
});
