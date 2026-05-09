import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  TextractClient,
  StartDocumentAnalysisCommand,
  GetDocumentAnalysisCommand,
} from "@aws-sdk/client-textract";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, ".env") });

const requiredEnvVars = [
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "S3_BUCKET",
];

for (const key of requiredEnvVars) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const PORT = Number(process.env.PORT || 4000);
const TEXTRACT_FEATURES = ["QUERIES", "TABLES", "FORMS", "LAYOUT"];

console.log("AWS_REGION:", process.env.AWS_REGION);
console.log("S3_BUCKET:", process.env.S3_BUCKET);
console.log("TEXTRACT_FEATURES:", TEXTRACT_FEATURES.join(", "));

const app = express();

app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    const isPdf =
      file.mimetype === "application/pdf" ||
      file.originalname.toLowerCase().endsWith(".pdf");

    if (!isPdf) {
      return cb(new Error("Only PDF files are supported."));
    }

    cb(null, true);
  },
});

const s3 = new S3Client({ region: process.env.AWS_REGION });
const textract = new TextractClient({ region: process.env.AWS_REGION });

const queries = [
  { Text: "What is the bill of lading number?", Alias: "bill_of_lading_number" },
  { Text: "What is the B/L number?", Alias: "bill_of_lading_number_alt" },
  { Text: "What is the B/L-AWB number?", Alias: "bill_of_lading_airway_number" },
  { Text: "What is the master bill of lading number?", Alias: "master_bill_of_lading_number" },
  { Text: "What is the house bill of lading number?", Alias: "house_bill_of_lading_number" },

  { Text: "What is the invoice number?", Alias: "invoice_number" },
  { Text: "What is the commercial invoice number?", Alias: "commercial_invoice_number" },
  { Text: "What is the document number?", Alias: "document_number" },

  { Text: "Who is the shipper?", Alias: "shipper_name" },
  { Text: "What is the shipper name?", Alias: "shipper_name_alt" },
  { Text: "What is the shipper address?", Alias: "shipper_address" },

  { Text: "Who is the consignee?", Alias: "consignee_name" },
  { Text: "What is the consignee name?", Alias: "consignee_name_alt" },
  { Text: "What is the consignee address?", Alias: "consignee_address" },

  { Text: "What is the total value of goods?", Alias: "total_value_of_goods" },
  { Text: "What is the invoice total?", Alias: "invoice_total" },
  { Text: "What is the total invoice value?", Alias: "total_invoice_value" },
  { Text: "What is the total amount?", Alias: "total_amount" },
  { Text: "What is the grand total?", Alias: "grand_total" },
];

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "reform-document-portal-api",
  });
});

app.get("/api/schema", (req, res) => {
  res.json({
    fields: [
      "bill_of_lading_number",
      "invoice_number",
      "shipper_name",
      "shipper_address",
      "consignee_name",
      "consignee_address",
      "total_value_of_goods",
    ],
    line_item_fields: ["quantity", "description", "value", "hts_code"],
  });
});

app.post("/api/extract", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No PDF uploaded." });
    }

    const includeRawTables = req.query.includeRawTables === "true";
    const result = await processPdfWithTextract(req.file, { includeRawTables });

    res.json(result);
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Extraction failed.",
    });
  }
});

app.post("/api/extract-summary", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No PDF uploaded." });
    }

    const result = await processPdfWithTextract(req.file, {
      includeRawTables: false,
    });

    res.json({
      document_type: result.document_type,
      quality_score: result.quality_score,
      fields: result.fields,
      line_item_count: result.line_items.length,
      cargo_row_count: result.cargo_rows.length,
      warnings: result.warnings,
      extraction_metadata: result.extraction_metadata,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Extraction failed.",
    });
  }
});

async function processPdfWithTextract(file, options = {}) {
  const safeName = file.originalname.replace(/[^\w.\-]/g, "_");
  const s3Key = `uploads/${Date.now()}-${safeName}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: s3Key,
      Body: file.buffer,
      ContentType: "application/pdf",
    })
  );

  const startResponse = await textract.send(
    new StartDocumentAnalysisCommand({
      DocumentLocation: {
        S3Object: {
          Bucket: process.env.S3_BUCKET,
          Name: s3Key,
        },
      },
      FeatureTypes: TEXTRACT_FEATURES,
      QueriesConfig: {
        Queries: queries,
      },
    })
  );

  const { blocks, pages } = await waitForTextract(startResponse.JobId);

  return normalizeTextract(blocks, {
    pages,
    originalFileName: file.originalname,
    s3Key,
    includeRawTables: options.includeRawTables,
  });
}

async function waitForTextract(jobId) {
  let blocks = [];
  let nextToken = undefined;
  let pages = 0;
  let polls = 0;
  const maxPolls = 120;

  while (true) {
    polls += 1;

    if (polls > maxPolls) {
      throw new Error("Textract timed out. Please try again.");
    }

    const response = await textract.send(
      new GetDocumentAnalysisCommand({
        JobId: jobId,
        NextToken: nextToken,
      })
    );

    if (response.JobStatus === "FAILED") {
      throw new Error(response.StatusMessage || "Textract job failed.");
    }

    if (response.JobStatus === "IN_PROGRESS") {
      await sleep(1500);
      continue;
    }

    if (response.JobStatus === "SUCCEEDED") {
      pages = response.DocumentMetadata?.Pages || pages;
      blocks.push(...(response.Blocks || []));

      if (response.NextToken) {
        nextToken = response.NextToken;
        continue;
      }

      return { blocks, pages };
    }

    await sleep(1500);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTextract(blocks, options = {}) {
  const byId = new Map(blocks.map((block) => [block.Id, block]));

  const fullText = extractFullText(blocks);
  const lines = extractLines(blocks);
  const queryAnswers = getQueryAnswers(blocks, byId);
  const formFields = getFormFields(blocks, byId);

  const fields = buildTopLevelFields(queryAnswers, formFields, fullText);

  const partyFields = extractPartyFieldsFromLayout(lines);
  mergePartyFields(fields, partyFields);

  const tables = extractTables(blocks, byId);
  let line_items = parseInvoiceLineItems(tables);
  let cargo_rows = parseCargoRows(tables);

  const document_type = detectDocumentType(fields, line_items, cargo_rows, fullText);

  if (document_type === "commercial_invoice") {
    const wrappedTableItems = parseModelQuantityUnitExtensionLineItems(fullText);

    if (wrappedTableItems.length > 0) {
      line_items = wrappedTableItems;
      cargo_rows = [];
    } else {
      line_items = repairEmbeddedQuantityLineItems(line_items);
    }
  }

  if (document_type === "bill_of_lading") {
    const bolLineItems = [
      ...parseVehicleBillOfLadingLineItems(fullText),
      ...parseContainerCargoBillOfLadingLineItems(fullText),
    ];

    fields.invoice_number = emptyField();
    fields.total_value_of_goods = emptyField();

    if (bolLineItems.length > 0) {
      line_items = bolLineItems;
      cargo_rows = [];
    }
  }

  postProcessPartyFields(fields);

  const warnings = validateExtraction(fields, line_items, cargo_rows, document_type);
  const quality_score = computeQualityScore(
    fields,
    line_items,
    cargo_rows,
    document_type
  );

  return {
    document_type,
    quality_score,
    fields,
    line_items,
    cargo_rows,
    warnings,
    extraction_metadata: {
      original_file_name: options.originalFileName || null,
      pages: options.pages || null,
      textract_features: TEXTRACT_FEATURES,
      raw_table_count: tables.length,
      line_item_count: line_items.length,
      cargo_row_count: cargo_rows.length,
    },
    raw_tables: options.includeRawTables ? tables : [],
  };
}

function extractFullText(blocks) {
  return blocks
    .filter((block) => block.BlockType === "LINE" && block.Text)
    .map((block) => block.Text)
    .join("\n");
}

function extractLines(blocks) {
  return blocks
    .filter((block) => block.BlockType === "LINE" && block.Text)
    .map((block) => ({
      text: cleanText(block.Text || ""),
      confidence: block.Confidence ? block.Confidence / 100 : 0,
      page: block.Page || null,
      bbox: block.Geometry?.BoundingBox
        ? {
            left: block.Geometry.BoundingBox.Left,
            top: block.Geometry.BoundingBox.Top,
            width: block.Geometry.BoundingBox.Width,
            height: block.Geometry.BoundingBox.Height,
          }
        : null,
    }))
    .sort(readingOrderSort);
}

function readingOrderSort(a, b) {
  if ((a.page || 0) !== (b.page || 0)) return (a.page || 0) - (b.page || 0);

  const aTop = a.bbox?.top || 0;
  const bTop = b.bbox?.top || 0;

  if (Math.abs(aTop - bTop) > 0.015) return aTop - bTop;

  return (a.bbox?.left || 0) - (b.bbox?.left || 0);
}

function buildTopLevelFields(queryAnswers, formFields, fullText) {
  const billOfLading = chooseField({
    queryCandidates: queryCandidates(queryAnswers, [
      "bill_of_lading_number",
      "bill_of_lading_number_alt",
      "bill_of_lading_airway_number",
      "master_bill_of_lading_number",
      "house_bill_of_lading_number",
    ]),
    formCandidates: formCandidates(formFields, [
      "bill of lading number",
      "b/l number",
      "b/l no",
      "bol number",
      "mbl",
      "hbl",
    ]),
    regexCandidates: [
      regexField(
        fullText,
        [
          /B\s*\/\s*L-AWB\s+NO\.?\s*([A-Z0-9\-\/ ]{4,30})/i,
          /B\s*\/\s*L(?:\s+No\.?|\s+NUMBER)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/ ]{5,29})/i,
          /B\s*\/\s*L:\s*([A-Z0-9][A-Z0-9\-\/ ]{5,29})/i,
          /MBL:\s*([A-Z0-9\-\/ ]{4,30})/i,
          /\b(HBL[A-Z0-9]{4,})\b/i,
          /HBL\s*[:#]?\s*([A-Z0-9\-\/ ]{4,30})/i,
        ],
        0.8
      ),
    ],
    validator: isLikelyBolNumber,
  });

  const invoiceNumber = chooseField({
    queryCandidates: queryCandidates(queryAnswers, [
      "invoice_number",
      "commercial_invoice_number",
      "document_number",
    ]),
    formCandidates: formCandidates(formFields, [
      "invoice number",
      "invoice no",
      "invoice #",
      "commercial invoice number",
      "document number",
    ]),
    regexCandidates: [
      regexField(
        fullText,
        [
          /Invoice(?:\s+No\.?|\s+number)?\s*[:#]?\s*([A-Z0-9\-\/]{4,30})/i,
          /INVOICE NO\s*([A-Z0-9\-\/]{4,30})/i,
        ],
        0.55
      ),
    ],
    validator: isLikelyInvoiceNumber,
  });

  const shipperName = chooseField({
    queryCandidates: queryCandidates(queryAnswers, [
      "shipper_name",
      "shipper_name_alt",
    ]),
    formCandidates: [
      ...formCandidates(formFields, ["shipper name", "exporter name"]),
      ...formCandidates(formFields, ["shipper", "exporter", "seller", "consignor"]),
    ],
    regexCandidates: [],
    validator: hasText,
  });

  const shipperAddress = chooseField({
    queryCandidates: queryCandidates(queryAnswers, ["shipper_address"]),
    formCandidates: formCandidates(formFields, [
      "shipper address",
      "exporter address",
      "seller address",
      "consignor address",
    ]),
    regexCandidates: [],
    validator: hasText,
  });

  const consigneeName = chooseField({
    queryCandidates: queryCandidates(queryAnswers, [
      "consignee_name",
      "consignee_name_alt",
    ]),
    formCandidates: [
      ...formCandidates(formFields, ["consignee name"]),
      ...formCandidates(formFields, ["consigned to"]),
      ...formCandidates(formFields, ["consignee", "ship to", "sold to", "buyer", "importer"]),
    ],
    regexCandidates: [],
    validator: hasText,
  });

  const consigneeAddress = chooseField({
    queryCandidates: queryCandidates(queryAnswers, ["consignee_address"]),
    formCandidates: formCandidates(formFields, [
      "consignee address",
      "consigned to address",
      "ship to address",
      "sold to address",
      "buyer address",
      "importer address",
    ]),
    regexCandidates: [],
    validator: hasText,
  });

  const totalValue = chooseField({
    queryCandidates: queryCandidates(queryAnswers, [
      "total_value_of_goods",
      "invoice_total",
      "total_invoice_value",
      "total_amount",
      "grand_total",
    ]),
    formCandidates: formCandidates(formFields, [
      "invoice total",
      "total invoice value",
      "total value",
      "total amount",
      "grand total",
    ]),
    regexCandidates: [
      regexField(
        fullText,
        [
          /Invoice total\s*([\$]?\s*[\d,]+\.\d{2})/i,
          /Grand total\s*[:\-]?\s*([\$]?\s*[\d,]+\.\d{2})/i,
          /TOTAL\s*\$?\s*([\d,]+\.\d{2})/i,
        ],
        0.55
      ),
    ],
    validator: isLikelyMoney,
  });

  enrichMoneyField(totalValue);

  return {
    bill_of_lading_number: billOfLading,
    invoice_number: invoiceNumber,
    shipper_name: shipperName,
    shipper_address: shipperAddress,
    consignee_name: consigneeName,
    consignee_address: consigneeAddress,
    total_value_of_goods: totalValue,
  };
}

function extractPartyFieldsFromLayout(lines) {
  const shipperBlock =
    extractLabeledPartyBlock(lines, SHIPPER_LABELS, "shipper") ||
    extractHeaderPartyBlock(lines);

  const consigneeBlock = extractLabeledPartyBlock(
    lines,
    CONSIGNEE_LABELS,
    "consignee"
  );

  const result = {};

  if (shipperBlock) {
    if (shipperBlock.name) result.shipper_name = shipperBlock.name;
    if (shipperBlock.address) result.shipper_address = shipperBlock.address;
  }

  if (consigneeBlock) {
    if (consigneeBlock.name) result.consignee_name = consigneeBlock.name;
    if (consigneeBlock.address) result.consignee_address = consigneeBlock.address;
  }

  return result;
}

const SHIPPER_LABELS = [
  /\bshipper\b/i,
  /\bexporter\b/i,
  /\bconsignor\b/i,
  /\bseller\b/i,
  /\bsold by\b/i,
];

const CONSIGNEE_LABELS = [
  /\bconsignee\b/i,
  /\bconsigned to\b/i,
  /\bship to\b/i,
  /\bsold to\b/i,
  /\bbuyer\b/i,
  /\bimporter\b/i,
  /\bmessrs\b/i,
];

const SECTION_STOP_PATTERN =
  /\b(invoice|commercial invoice|bill of lading|notify|forwarder|carrier|vessel|voyage|booking|place of receipt|port of|freight|charges|description|commodity|quantity|unit price|extension|total|subtotal|terms|signature|page)\b/i;

function extractLabeledPartyBlock(lines, labelPatterns, role) {
  const candidates = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const text = line.text;

    if (!labelPatterns.some((pattern) => pattern.test(text))) continue;
    if (role === "shipper" && /shipper seal/i.test(text)) continue;

    const sameLineValue = stripPartyLabel(text, labelPatterns);
    const blockLines = [];

    if (sameLineValue && sameLineValue.length > 2 && !isMostlyLabel(sameLineValue)) {
      blockLines.push({ ...line, text: sameLineValue });
    }

    const labelLeft = line.bbox?.left ?? 0;
    const labelPage = line.page;

    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      const next = lines[j];
      if (next.page !== labelPage) break;

      const nextText = next.text;
      if (!nextText) continue;

      const nextLeft = next.bbox?.left ?? labelLeft;
      const isNearbyColumn = Math.abs(nextLeft - labelLeft) <= 0.38;
      const nextStartsNewParty = [...SHIPPER_LABELS, ...CONSIGNEE_LABELS].some(
        (pattern) => pattern.test(nextText)
      );

      if (nextStartsNewParty && blockLines.length > 0) break;
      if (SECTION_STOP_PATTERN.test(nextText) && blockLines.length > 0) break;
      if (!isNearbyColumn && blockLines.length > 0) break;
      if (isMostlyLabel(nextText)) continue;

      blockLines.push(next);
    }

    const parsed = parsePartyBlock(blockLines);
    if (!parsed) continue;

    candidates.push(parsed);
  }

  if (!candidates.length) return null;

  return candidates.sort((a, b) => b.score - a.score)[0];
}

function stripPartyLabel(text, labelPatterns) {
  let stripped = cleanText(text);

  for (const pattern of labelPatterns) {
    stripped = stripped.replace(pattern, " ");
  }

  stripped = stripped.replace(/^[:#\-\s]+/, "");
  return cleanText(stripped);
}

function parsePartyBlock(blockLines) {
  const usefulLines = blockLines
    .map((line) => ({ ...line, text: cleanText(line.text) }))
    .filter((line) => line.text && !isMostlyLabel(line.text))
    .filter((line) => !/^(tel|phone|fax|email|contact|attn)\b/i.test(line.text));

  if (!usefulLines.length) return null;

  const nameLines = [];
  const addressLines = [];

  for (const line of usefulLines) {
    if (addressLines.length === 0 && shouldTreatAsNameLine(line.text, nameLines)) {
      nameLines.push(line);
    } else {
      addressLines.push(line);
    }
  }

  if (!nameLines.length) {
    nameLines.push(usefulLines[0]);
    addressLines.push(...usefulLines.slice(1));
  }

  const nameValue = cleanPartyName(nameLines.map((line) => line.text).join(" "));
  const addressValue = cleanAddress(addressLines.map((line) => line.text).join(" "));

  if (!nameValue && !addressValue) return null;

  const combinedLines = [...nameLines, ...addressLines];
  const confidence = clamp(average(combinedLines.map((line) => line.confidence)) + 0.08, 0, 0.92);

  return {
    name: nameValue
      ? {
          value: nameValue,
          confidence,
          page: nameLines[0]?.page || null,
          bbox: unionBBoxes(nameLines),
        }
      : null,
    address: addressValue
      ? {
          value: addressValue,
          confidence,
          page: addressLines[0]?.page || nameLines[0]?.page || null,
          bbox: unionBBoxes(addressLines.length ? addressLines : nameLines),
        }
      : null,
    score: scorePartyBlock(nameValue, addressValue, confidence),
  };
}

function shouldTreatAsNameLine(text, existingNameLines) {
  if (!existingNameLines.length) return true;

  const lower = text.toLowerCase();

  if (/^(de\s+c\.v\.?|s\.?a\.?|ltd\.?|llc|inc\.?|corp\.?|corporation)$/i.test(text)) {
    return true;
  }

  if (existingNameLines.length >= 2) return false;
  if (isAddressLike(text)) return false;
  if (/\b(street|st\.?|avenue|ave\.?|road|rd\.?|blvd|boulevard|calle|zona|p\.o\.?|box|km\b|suite|floor|fl\b)\b/i.test(lower)) return false;

  return hasCompanySuffix(text);
}

function isAddressLike(text) {
  const lower = text.toLowerCase();
  const hasDigit = /\d/.test(text);
  const hasAddressWord =
    /\b(street|st\.?|avenue|ave\.?|road|rd\.?|blvd|boulevard|drive|dr\.?|lane|ln\.?|calle|zona|p\.o\.?|box|km\b|floor|suite|city|state|province|zip|postal)\b/i.test(lower);
  const hasCountryOrCity =
    /\b(united states|usa|u\.s\.|honduras|costa rica|gibraltar|tanzania|miami|crystal lake|bridgewater|san jose|tegucigalpa|dar es salaam|choloma)\b/i.test(lower);

  return (hasDigit && hasAddressWord) || hasCountryOrCity;
}

function hasCompanySuffix(text) {
  return /\b(inc\.?|llc|ltd\.?|corp\.?|corporation|company|co\.?|logistics|international|tools|s\.?a\.?|s\.a|de\s+c\.v\.?)\b/i.test(text);
}

function isMostlyLabel(text) {
  const normalized = normalizeLabel(text);

  return [
    "shipper",
    "exporter",
    "consignee",
    "consigned to",
    "ship to",
    "sold to",
    "buyer",
    "seller",
    "notify party",
    "forwarder",
  ].includes(normalized);
}

function scorePartyBlock(name, address, confidence) {
  let score = confidence;

  if (name) score += 0.15;
  if (address) score += 0.15;
  if (hasCompanySuffix(name || "")) score += 0.1;
  if (isAddressLike(address || "")) score += 0.1;
  if (isNoisePartyName(name || "")) score -= 0.35;

  return score;
}

function extractHeaderPartyBlock(lines) {
  const firstPageLines = lines.filter((line) => line.page === 1 && line.bbox?.top <= 0.22);
  const candidates = [];

  for (let i = 0; i < firstPageLines.length; i++) {
    const line = firstPageLines[i];
    const text = line.text;

    if (!hasCompanySuffix(text)) continue;
    if (SECTION_STOP_PATTERN.test(text)) continue;
    if (isNoisePartyName(text)) continue;

    const addressLines = [];

    for (let j = i + 1; j < Math.min(firstPageLines.length, i + 6); j++) {
      const next = firstPageLines[j];
      if ((next.bbox?.top || 0) - (line.bbox?.top || 0) > 0.12) break;
      if (hasCompanySuffix(next.text) && !isAddressLike(next.text)) break;
      if (SECTION_STOP_PATTERN.test(next.text)) break;

      if (isAddressLike(next.text) || /\d/.test(next.text)) {
        addressLines.push(next);
      }
    }

    candidates.push({
      name: {
        value: cleanPartyName(text),
        confidence: clamp(line.confidence + 0.05, 0, 0.9),
        page: line.page || null,
        bbox: line.bbox || null,
      },
      address: addressLines.length
        ? {
            value: cleanAddress(addressLines.map((item) => item.text).join(" ")),
            confidence: clamp(average(addressLines.map((item) => item.confidence)) + 0.05, 0, 0.88),
            page: addressLines[0].page || null,
            bbox: unionBBoxes(addressLines),
          }
        : null,
      score: scorePartyBlock(text, addressLines.map((item) => item.text).join(" "), line.confidence),
    });
  }

  if (!candidates.length) return null;

  return candidates.sort((a, b) => b.score - a.score)[0];
}

function mergePartyFields(fields, partyFields) {
  const mapping = [
    ["shipper_name", partyFields.shipper_name],
    ["shipper_address", partyFields.shipper_address],
    ["consignee_name", partyFields.consignee_name],
    ["consignee_address", partyFields.consignee_address],
  ];

  for (const [key, candidate] of mapping) {
    if (!candidate?.value) continue;

    const current = fields[key] || emptyField();

    if (shouldReplaceField(current, candidate, key)) {
      fields[key] = candidate;
    }
  }
}

function shouldReplaceField(current, candidate, key) {
  if (!candidate?.value) return false;
  if (isBadPartyValue(candidate.value)) return false;

  if (!current?.value) return true;

  const currentIsBad = isBadPartyValue(current.value) || isNoisePartyName(current.value);
  const candidateConfidence = candidate.confidence || 0;
  const currentConfidence = current.confidence || 0;

  if (currentIsBad && candidateConfidence >= 0.55) return true;

  if (key.endsWith("_name")) {
    if (isAddressLike(candidate.value)) return false;
    if (currentConfidence >= 0.85 && !isBadPartyValue(current.value)) return false;
    if (current.value.length > 70 && candidate.value.length < current.value.length) return true;
  }

  if (key.endsWith("_address")) {
    if (!isAddressLike(candidate.value)) return false;
    if (currentConfidence >= 0.75 && isAddressLike(current.value)) return false;
    if (candidate.value.length > current.value.length + 18 && candidateConfidence >= 0.65) return true;
  }

  return false;
}

function isNoisePartyName(value) {
  const text = cleanText(value);
  if (!text) return true;

  const normalized = normalizeLabel(text);

  if (["fwdn", "page", "total", "terms", "freight", "charges", "prepaid", "collect"].includes(normalized)) {
    return true;
  }

  return /^[A-Z]{2,5}$/.test(text) && !hasCompanySuffix(text);
}

function isBadPartyValue(value) {
  const text = cleanText(value);
  const normalized = normalizeLabel(text);

  if (!text) return true;

  const badPatterns = [
    /particulars furnished by/i,
    /negotiable only if consigned/i,
    /name and address/i,
    /^'?s reference$/i,
    /issuing bank/i,
    /l\/c no\.?/i,
    /template by/i,
    /subject to correction/i,
  ];

  if (badPatterns.some((pattern) => pattern.test(text))) return true;

  const badNormalizedValues = new Set([
    "particulars furnished by",
    "name and address",
    "s reference",
    "issuing bank l c no",
  ]);

  return badNormalizedValues.has(normalized);
}

function unionBBoxes(lines) {
  const boxes = lines.map((line) => line.bbox).filter(Boolean);
  if (!boxes.length) return null;

  const left = Math.min(...boxes.map((box) => box.left));
  const top = Math.min(...boxes.map((box) => box.top));
  const right = Math.max(...boxes.map((box) => box.left + box.width));
  const bottom = Math.max(...boxes.map((box) => box.top + box.height));

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

function getQueryAnswers(blocks, byId) {
  const answers = {};

  for (const block of blocks) {
    if (block.BlockType !== "QUERY") continue;

    const alias = block.Query?.Alias;
    const answerRel = block.Relationships?.find((rel) => rel.Type === "ANSWER");
    const answerId = answerRel?.Ids?.[0];
    const answerBlock = byId.get(answerId);

    if (alias && answerBlock) {
      answers[alias] = fieldFromBlock(answerBlock);
    }
  }

  return answers;
}

function getFormFields(blocks, byId) {
  const formFields = [];

  for (const block of blocks) {
    if (block.BlockType !== "KEY_VALUE_SET") continue;
    if (!block.EntityTypes?.includes("KEY")) continue;

    const keyText = getBlockChildText(block, byId);
    const valueRel = block.Relationships?.find((rel) => rel.Type === "VALUE");
    const valueId = valueRel?.Ids?.[0];
    const valueBlock = byId.get(valueId);

    if (!keyText || !valueBlock) continue;

    const valueText = getBlockChildText(valueBlock, byId);

    formFields.push({
      key: keyText,
      normalized_key: normalizeLabel(keyText),
      field: {
        value: cleanText(valueText),
        confidence: valueBlock.Confidence ? valueBlock.Confidence / 100 : 0,
        page: valueBlock.Page || block.Page || null,
        bbox: valueBlock.Geometry?.BoundingBox
          ? {
              left: valueBlock.Geometry.BoundingBox.Left,
              top: valueBlock.Geometry.BoundingBox.Top,
              width: valueBlock.Geometry.BoundingBox.Width,
              height: valueBlock.Geometry.BoundingBox.Height,
            }
          : null,
      },
    });
  }

  return formFields;
}

function getBlockChildText(block, byId) {
  const childRel = block.Relationships?.find((rel) => rel.Type === "CHILD");
  const childIds = childRel?.Ids || [];

  return childIds
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((child) => child.Text || "")
    .join(" ")
    .trim();
}

function queryCandidates(queryAnswers, aliases) {
  return aliases.map((alias) => queryAnswers[alias]).filter(Boolean);
}

function formCandidates(formFields, labels) {
  const normalizedLabels = labels.map(normalizeLabel);

  return formFields
    .map((item) => {
      const score = labelMatchScore(item.normalized_key, normalizedLabels);
      if (score <= 0) return null;

      return {
        ...item.field,
        confidence: clamp(item.field.confidence * score, 0, 0.9),
      };
    })
    .filter(Boolean);
}

function regexField(text, patterns, confidence) {
  for (const pattern of patterns) {
    const match = String(text || "").match(pattern);

    if (match?.[1]) {
      return {
        value: cleanText(match[1]),
        confidence,
        page: null,
        bbox: null,
      };
    }
  }

  return emptyField();
}

function chooseField({
  queryCandidates = [],
  formCandidates = [],
  regexCandidates = [],
  validator = hasText,
}) {
  const query = bestValidField(queryCandidates, validator);
  if (query.value) return query;

  const form = bestValidField(formCandidates, validator);
  if (form.value) return form;

  const regex = bestValidField(regexCandidates, validator);
  if (regex.value) return regex;

  return emptyField();
}

function bestValidField(candidates, validator) {
  const valid = candidates.filter((field) => {
    if (!field || !field.value) return false;
    return validator(field.value);
  });

  if (!valid.length) return emptyField();

  return valid.sort((a, b) => b.confidence - a.confidence)[0];
}

function labelMatchScore(key, labels) {
  for (const label of labels) {
    if (key === label) return 1.0;
  }

  for (const label of labels) {
    if (key.includes(label)) return 0.85;
  }

  return 0;
}

function normalizeLabel(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fieldFromBlock(block) {
  const box = block.Geometry?.BoundingBox;

  return {
    value: cleanText(block.Text || ""),
    confidence: block.Confidence ? block.Confidence / 100 : 0,
    page: block.Page || null,
    bbox: box
      ? {
          left: box.Left,
          top: box.Top,
          width: box.Width,
          height: box.Height,
        }
      : null,
  };
}

function emptyField() {
  return {
    value: "",
    confidence: 0,
    page: null,
    bbox: null,
  };
}

function extractTables(blocks, byId) {
  const tables = [];

  for (const tableBlock of blocks) {
    if (tableBlock.BlockType !== "TABLE") continue;

    const childRel = tableBlock.Relationships?.find(
      (rel) => rel.Type === "CHILD"
    );
    const childIds = childRel?.Ids || [];

    const cells = childIds
      .map((id) => byId.get(id))
      .filter((block) => block?.BlockType === "CELL")
      .map((cell) => ({
        row: cell.RowIndex,
        col: cell.ColumnIndex,
        text: getCellText(cell, byId),
        confidence: cell.Confidence ? cell.Confidence / 100 : 0,
        page: cell.Page || null,
        bbox: cell.Geometry?.BoundingBox
          ? {
              left: cell.Geometry.BoundingBox.Left,
              top: cell.Geometry.BoundingBox.Top,
              width: cell.Geometry.BoundingBox.Width,
              height: cell.Geometry.BoundingBox.Height,
            }
          : null,
      }));

    const rows = {};

    for (const cell of cells) {
      if (!rows[cell.row]) rows[cell.row] = [];
      rows[cell.row].push(cell);
    }

    const normalizedRows = Object.keys(rows)
      .sort((a, b) => Number(a) - Number(b))
      .map((rowNumber) => rows[rowNumber].sort((a, b) => a.col - b.col));

    tables.push(normalizedRows);
  }

  return tables;
}

function getCellText(cell, byId) {
  const childRel = cell.Relationships?.find((rel) => rel.Type === "CHILD");
  const childIds = childRel?.Ids || [];

  return childIds
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((child) => child.Text || "")
    .join(" ")
    .trim();
}

function parseInvoiceLineItems(tables) {
  const items = [];

  for (const table of tables) {
    const headerIndex = table.findIndex((row) => {
      const rowText = row.map((cell) => cell.text).join(" ").toLowerCase();
      return isInvoiceLineItemHeader(rowText);
    });

    if (headerIndex === -1) continue;

    const header = table[headerIndex].map((cell) => cell.text.toLowerCase());

    const qtyCol = findColumnPriority(header, ["ship qty", "quantity", "qty"]);
    const descCol = findColumnPriority(header, [
      "description",
      "commodities",
      "commodity",
      "model no",
      "model",
      "part number",
    ]);
    const htsCol = findColumnPriority(header, ["htsus", "hts"]);
    const valueCol = findValueColumn(header);

    for (let i = headerIndex + 1; i < table.length; i++) {
      const row = table[i];
      const rowText = row.map((cell) => cell.text).join(" ").trim();
      const lower = rowText.toLowerCase();

      if (!rowText) continue;
      if (isSummaryOrTotalRow(lower)) continue;

      const qty = getCell(row, qtyCol);
      const desc = getCell(row, descCol);
      const value = getCell(row, valueCol);
      const hts = getCell(row, htsCol);

      const usefulText = [qty?.text, desc?.text, value?.text, hts?.text]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      if (!usefulText) continue;
      if (isSummaryOrTotalRow(usefulText)) continue;

      const item = {
        quantity: quantityField(qty),
        description: descriptionField(desc || row[0]),
        value: moneyField(value),
        hts_code: htsField(hts),
        row_confidence: average([
          qty?.confidence,
          desc?.confidence,
          value?.confidence,
          hts?.confidence,
        ]),
      };

      if (
        !item.description.value &&
        !item.quantity.value &&
        !item.value.value &&
        !item.hts_code.value
      ) {
        continue;
      }

      items.push(item);
    }
  }

  return items.slice(0, 50);
}

function isInvoiceLineItemHeader(rowText) {
  const hasDescription =
    rowText.includes("description") ||
    rowText.includes("commodity") ||
    rowText.includes("commodities") ||
    rowText.includes("model no") ||
    rowText.includes("part number");

  const hasValueColumn =
    rowText.includes("qty") ||
    rowText.includes("quantity") ||
    rowText.includes("price") ||
    rowText.includes("extended") ||
    rowText.includes("extension") ||
    rowText.includes("value") ||
    rowText.includes("amount") ||
    rowText.includes("hts") ||
    rowText.includes("htsus");

  return hasDescription && hasValueColumn;
}

function parseCargoRows(tables) {
  const cargoRows = [];

  for (const table of tables) {
    const headerIndex = table.findIndex((row) => {
      const rowText = row.map((cell) => cell.text).join(" ").toLowerCase();

      return (
        rowText.includes("kind of packages") ||
        rowText.includes("description of goods") ||
        rowText.includes("marks and numbers") ||
        rowText.includes("measurement")
      );
    });

    if (headerIndex === -1) continue;

    const header = table[headerIndex].map((cell) => cell.text.toLowerCase());

    const descriptionCol = findColumnPriority(header, [
      "description of goods",
      "description",
      "kind of packages",
      "marks and numbers",
    ]);
    const weightCol = findColumnPriority(header, ["gross weight", "weight"]);
    const measurementCol = findColumnPriority(header, ["measurement", "cbm"]);

    for (const row of table.slice(headerIndex + 1)) {
      const rowText = row.map((cell) => cell.text).join(" ").trim();
      const lower = rowText.toLowerCase();

      if (!rowText) continue;
      if (lower.includes("above particulars")) continue;

      const description = getCell(row, descriptionCol) || row[0];
      const weight = getCell(row, weightCol);
      const measurement = getCell(row, measurementCol);

      if (!description?.text && !weight?.text && !measurement?.text) continue;

      cargoRows.push({
        description: descriptionField(description),
        weight: cellToField(weight),
        measurement: cellToField(measurement),
        row_confidence: average([
          description?.confidence,
          weight?.confidence,
          measurement?.confidence,
        ]),
      });
    }
  }

  return cargoRows.slice(0, 50);
}

function parseVehicleBillOfLadingLineItems(fullText) {
  const text = cleanText(
    String(fullText || "")
      .replace(/O\s*R\s*I\s*G\s*I\s*N\s*A\s*L/gi, " ")
      .replace(/MAERSK\s*LINE/gi, " ")
      .replace(/AccessoriesI/gi, "Accessories Included")
  );

  const hasBol = /bill of lading|B\s*\/\s*L/i.test(text);
  const hasVehicles = /Vehicle Ref and Type/i.test(text);

  if (!hasBol || !hasVehicles) return [];

  const shippingMark = extractShippingMark(text);

  const vehicleMatches = [
    ...text.matchAll(
      /Vehicle Ref and Type\s*([0-9]{5,})\s+([\s\S]*?)(?=Vehicle Ref and Type\s*[0-9]{5,}|Shipping Marks:|MSKU\d+|PONU\d+|FREIGHT|CY\/CY|$)/gi
    ),
  ];

  const vehicles = vehicleMatches
    .map((match) => parseVehicleRecord(match[1], match[2]))
    .filter(Boolean);

  if (vehicles.length < 2) return [];

  const items = [];

  if (vehicles[0] && vehicles[1]) {
    items.push(
      makeSyntheticLineItem({
        quantity: 2,
        description: cleanText(
          [
            "Container containing 2 vehicles.",
            buildVehicleDescription(vehicles[0]),
            buildVehicleDescription(vehicles[1]),
            shippingMark ? `Shipping mark: ${shippingMark}.` : "",
          ].join(" ")
        ),
        confidence: 0.75,
      })
    );
  }

  for (const vehicle of vehicles.slice(2)) {
    items.push(
      makeSyntheticLineItem({
        quantity: 1,
        description: cleanText(
          [
            "Container containing 1 vehicle.",
            buildVehicleDescription(vehicle),
            shippingMark ? `Shipping mark: ${shippingMark}.` : "",
          ].join(" ")
        ),
        confidence: 0.72,
      })
    );
  }

  return items.slice(0, 10);
}

function parseVehicleRecord(ref, rawBody) {
  const body = cleanText(
    String(rawBody || "")
      .replace(/Shipping Marks:.*/i, " ")
      .replace(/Accessories Included.*/i, " ")
      .replace(/Above particulars.*/i, " ")
  );

  const model =
    body.match(
      /^(.*?)(?=\s+Chassis No\.?|\s+Year of Manuf\.?|\s+Engine No\.?|\s+Grand Total Weight|\s+\d+(?:\.\d+)?\s*m3|$)/i
    )?.[1] || "";

  const chassis = body.match(/Chassis No\.?\s*([A-Z0-9\-]+)/i)?.[1] || "";
  const year = body.match(/Year of Manuf\.?\s*([0-9]{4})/i)?.[1] || "";
  const engine = body.match(/Engine No\.?\s*([A-Z0-9\-]+)/i)?.[1] || "";
  const weight =
    body.match(/Grand Total Weight\(Kg\)\s*([0-9.]+)/i)?.[1] || "";
  const measurement = body.match(/([0-9.]+)\s*m3/i)?.[1] || "";

  if (!ref || !cleanText(model)) return null;

  return {
    ref,
    model: cleanText(model),
    chassis,
    year,
    engine,
    weight,
    measurement,
  };
}

function buildVehicleDescription(vehicle) {
  return cleanText(
    [
      `Vehicle Ref: ${vehicle.ref}.`,
      vehicle.model ? `Type: ${vehicle.model}.` : "",
      vehicle.chassis ? `Chassis No: ${vehicle.chassis}.` : "",
      vehicle.year ? `Year of Manufacture: ${vehicle.year}.` : "",
      vehicle.engine ? `Engine No: ${vehicle.engine}.` : "",
      vehicle.weight ? `Weight: ${vehicle.weight} KG.` : "",
      vehicle.measurement ? `Measurement: ${vehicle.measurement} m3.` : "",
    ].join(" ")
  );
}

function extractShippingMark(text) {
  const compact = String(text || "").replace(/\s+/g, "");
  const match = compact.match(/[A-Z]{3}\d{2}-\d{10}/i);

  return match ? match[0].toUpperCase() : "";
}

function parseContainerCargoBillOfLadingLineItems(fullText) {
  const text = cleanText(String(fullText || ""));

  if (!/bill of lading/i.test(text)) return [];

  const containerMatch = text.match(
    /CNT:\s*([A-Z0-9]+)\s+(\d+)\s+PCS\s+([\d,.]+)\s*Kg\s+([\d,.]+)\s*(?:ft³|ft3|ft\^3|ft)/i
  );

  if (!containerMatch) return [];

  const container = containerMatch[1];
  const quantity = Number(containerMatch[2]);
  const weight = containerMatch[3];
  const measurement = containerMatch[4];

  const seal =
    text.match(/SEAL:\s*([A-Z0-9]+)/i)?.[1] ||
    text.match(/SEAL\s*:\s*([A-Z0-9]+)/i)?.[1] ||
    "";

  const cargoDetails = extractCargoDetailsNearContainer(fullText);

  return [
    makeSyntheticLineItem({
      quantity,
      description: cleanText(
        [
          `Container ${container}`,
          seal ? `seal ${seal}` : "",
          `${quantity} PCS`,
          `${weight} Kg`,
          `${measurement} ft³`,
          cargoDetails ? `Cargo details: ${cargoDetails}.` : "",
        ].join(", ")
      ),
      confidence: 0.78,
    }),
  ];
}

function extractCargoDetailsNearContainer(fullText) {
  const lines = String(fullText || "")
    .split(/\r?\n/)
    .map((line) => cleanText(line))
    .filter(Boolean);

  const containerIndex = lines.findIndex((line) => /CNT:\s*[A-Z0-9]+/i.test(line));
  if (containerIndex === -1) return "";

  const stopPattern =
    /^(AES|FREIGHT|CHARGES|PREPAID|COLLECT|TOTAL|GRAND TOTAL|COMMERCIAL INVOICE|BILL OF LADING|RELEASE|DATED|SIGNED)/i;

  const details = [];

  for (let i = containerIndex + 1; i < Math.min(lines.length, containerIndex + 20); i++) {
    const line = lines[i];

    if (stopPattern.test(line)) break;
    if (/^(SEAL|CNT|CONTAINER|PIER|PORT|VESSEL|VOYAGE|BOOKING)/i.test(line)) continue;
    if (/^\d+(\.\d+)?\s*(KG|KGS|CBM|PCS|FT)/i.test(line)) continue;
    if (line.length < 4) continue;

    details.push(line);
  }

  return [...new Set(details)].slice(0, 6).join("; ");
}

function parseModelQuantityUnitExtensionLineItems(fullText) {
  const lines = String(fullText || "")
    .split(/\r?\n/)
    .map((line) => cleanText(line))
    .filter(Boolean);

  const headerWindow = findHeaderWindow(lines, [
    "model no",
    "quantity",
    "unit price",
    "extension",
  ]);

  if (!headerWindow) return [];

  const itemLinePattern =
    /^([A-Z0-9][A-Z0-9_-]{5,})\s+(\d+(?:\.\d+)?)\s+([\d,.]+)\s+\$?\s*([\d,.]+)\s*(.*)$/i;

  const stopLinePattern =
    /^(SUBTOTAL|TOTAL|INVOICE NO|PAGE|AMERICAN DOLLAR|COMMERCIAL INVOICE|SIGNATURE|THESE ITEMS)/i;

  const headerLinePattern = /MODEL NO|QUANTITY|UNIT PRICE|EXTENSION/i;

  const items = [];

  for (let i = headerWindow.end + 1; i < lines.length; i++) {
    const line = normalizeLineForItemParsing(lines[i]);

    if (stopLinePattern.test(line)) break;
    if (headerLinePattern.test(line)) continue;

    const match = line.match(itemLinePattern);
    if (!match) continue;

    const modelNumber = cleanText(match[1]);
    const quantity = Number(match[2]);
    const unitPrice = parseMoney(match[3]);
    const extensionValue = parseMoney(match[4]);
    const sameLineDescription = cleanText(match[5] || "");

    if (
      !modelNumber ||
      !Number.isFinite(quantity) ||
      unitPrice === null ||
      extensionValue === null
    ) {
      continue;
    }

    const descriptionParts = [];

    if (sameLineDescription) {
      descriptionParts.push(sameLineDescription);
    }

    let j = i + 1;

    while (j < lines.length) {
      const nextLine = normalizeLineForItemParsing(lines[j]);

      if (stopLinePattern.test(nextLine)) break;
      if (headerLinePattern.test(nextLine)) break;
      if (itemLinePattern.test(nextLine)) break;

      descriptionParts.push(nextLine);
      j++;
    }

    const descriptionText = cleanText(descriptionParts.join(" "));

    if (!descriptionText || isSummaryOrTotalRow(descriptionText.toLowerCase())) {
      continue;
    }

    items.push(
      makeParsedInvoiceLineItem({
        quantity,
        description: `${modelNumber} - ${descriptionText}`,
        value: extensionValue,
        confidence: 0.86,
      })
    );

    i = j - 1;
  }

  return items.slice(0, 50);
}

function findHeaderWindow(lines, requiredLabels) {
  for (let start = 0; start < lines.length; start++) {
    let combined = "";

    for (let end = start; end < Math.min(lines.length, start + 12); end++) {
      combined += " " + normalizeHeaderText(lines[end]);

      const hasAllLabels = requiredLabels.every((label) =>
        combined.includes(label)
      );

      if (hasAllLabels) {
        return { start, end };
      }
    }
  }

  return null;
}

function normalizeHeaderText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeLineForItemParsing(text) {
  return cleanText(text)
    .replace(/\$\s+/g, "$")
    .replace(/(\d)\s+\.\s+(\d)/g, "$1.$2")
    .replace(/\s+/g, " ");
}

function repairEmbeddedQuantityLineItems(items) {
  return items.map((item) => {
    const description = cleanText(item.description?.value || "");
    const currentQuantity = parseNumber(item.quantity?.value || item.quantity?.raw_value || "");

    const match = description.match(
      /^([A-Z0-9][A-Z0-9_-]{5,})\s+(\d{1,5})\s+(.+)$/i
    );

    if (!match) return item;

    const modelNumber = cleanText(match[1]);
    const quantity = Number(match[2]);
    const itemDescription = cleanText(match[3]);

    const currentQuantityLooksWrong =
      currentQuantity !== null && currentQuantity > 10000;

    const parsedQuantityLooksValid =
      Number.isFinite(quantity) && quantity > 0 && quantity <= 10000;

    if (!currentQuantityLooksWrong || !parsedQuantityLooksValid) {
      return item;
    }

    return {
      ...item,
      quantity: {
        value: String(quantity),
        raw_value: String(quantity),
        parsed_value: quantity,
        confidence: Math.max(item.quantity?.confidence || 0, 0.78),
        page: item.quantity?.page || null,
        bbox: item.quantity?.bbox || null,
      },
      description: {
        value: `${modelNumber} - ${itemDescription}`,
        confidence: Math.max(item.description?.confidence || 0, 0.78),
        page: item.description?.page || null,
        bbox: item.description?.bbox || null,
      },
      row_confidence: Math.max(item.row_confidence || 0, 0.78),
    };
  });
}

function makeParsedInvoiceLineItem({ quantity, description, value, confidence }) {
  return {
    quantity: {
      value: String(quantity),
      raw_value: String(quantity),
      parsed_value: quantity,
      confidence,
      page: null,
      bbox: null,
    },
    description: {
      value: cleanText(description),
      confidence,
      page: null,
      bbox: null,
    },
    value: {
      value: value.toFixed(2),
      raw_value: value.toFixed(2),
      parsed_value: value,
      confidence,
      page: null,
      bbox: null,
    },
    hts_code: {
      value: "",
      raw_value: "",
      confidence: 0,
      page: null,
      bbox: null,
    },
    row_confidence: confidence,
  };
}

function makeSyntheticLineItem({ quantity, description, confidence }) {
  return {
    quantity: {
      value: String(quantity),
      raw_value: String(quantity),
      parsed_value: quantity,
      confidence,
      page: null,
      bbox: null,
    },
    description: {
      value: description,
      confidence,
      page: null,
      bbox: null,
    },
    value: {
      value: "",
      raw_value: "",
      parsed_value: null,
      confidence: 0,
      page: null,
      bbox: null,
    },
    hts_code: {
      value: "",
      raw_value: "",
      confidence: 0,
      page: null,
      bbox: null,
    },
    row_confidence: confidence,
  };
}

function findColumnPriority(header, terms) {
  for (const term of terms) {
    const index = header.findIndex((headerText) => headerText.includes(term));

    if (index >= 0) return index;
  }

  return -1;
}

function findValueColumn(header) {
  const extendedCol = findColumnPriority(header, ["extended", "extension"]);
  if (extendedCol >= 0) return extendedCol;

  const amountCol = findColumnPriority(header, [
    "amount",
    "value",
    "line total",
  ]);
  if (amountCol >= 0) return amountCol;

  const priceColumns = header
    .map((headerText, index) => ({ headerText, index }))
    .filter((item) => item.headerText.includes("price"));

  if (priceColumns.length) {
    return priceColumns[priceColumns.length - 1].index;
  }

  return -1;
}

function getCell(row, index) {
  if (index < 0) return null;
  return row[index] || null;
}

function cellToField(cell) {
  if (!cell) return emptyField();

  return {
    value: cleanText(cell.text || ""),
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function descriptionField(cell) {
  if (!cell) return emptyField();

  return {
    value: cleanText(cell.text),
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function quantityField(cell) {
  if (!cell) return emptyField();

  const parsed = parseNumber(cell.text);

  return {
    value: parsed === null ? cleanText(cell.text) : String(parsed),
    raw_value: cell.text || "",
    parsed_value: parsed,
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function moneyField(cell) {
  if (!cell) return emptyField();

  const parsed = parseMoney(cell.text);
  const display = parsed === null ? cleanText(cell.text) : parsed.toFixed(2);

  return {
    value: display,
    raw_value: cell.text || "",
    parsed_value: parsed,
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function htsField(cell) {
  if (!cell) return emptyField();

  const clean = cleanHtsCode(cell.text);

  return {
    value: clean || cleanText(cell.text),
    raw_value: cell.text || "",
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function cleanText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function cleanHtsCode(text) {
  const value = String(text || "");
  const match = value.match(/\b\d{6,10}\b/);

  return match ? match[0] : "";
}

function parseNumber(text) {
  const value = String(text || "").replace(/,/g, "");
  const match = value.match(/-?\d+(\.\d+)?/);

  if (!match) return null;

  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseMoney(text) {
  const value = String(text || "")
    .replace(/[$,]/g, "")
    .replace(/\s+/g, " ");

  const match = value.match(/-?\d+(\.\d+)?/);

  if (!match) return null;

  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function enrichMoneyField(field) {
  if (!field || !field.value) return field;

  const parsed = parseMoney(field.value);
  field.parsed_value = parsed;

  return field;
}

function hasText(value) {
  return Boolean(String(value || "").trim());
}

function isLikelyBolNumber(value) {
  const text = String(value || "").trim();

  if (!text) return false;
  if (isLikelyMoney(text)) return false;
  if (/\b(awb|number|no)\b/i.test(text)) return false;

  const lower = text.toLowerCase();
  const invalidWords = ["madrid", "gibraltar", "algeciras", "dar es salaam"];

  if (invalidWords.includes(lower)) return false;

  const digitCount = (text.match(/\d/g) || []).length;
  if (digitCount < 5) return false;

  return /^[A-Z0-9\-\/ ]{6,30}$/i.test(text);
}

function isLikelyInvoiceNumber(value) {
  const text = String(value || "").trim();

  if (!text) return false;
  if (isLikelyMoney(text)) return false;

  if (/^20\d{2}[A-Z0-9]*\s+\d{6,}$/i.test(text)) return false;
  if (/^CAT\d{4,}$/i.test(text)) return false;

  return /^[A-Z0-9\-\/]{4,30}$/i.test(text);
}

function isLikelyMoney(value) {
  const text = String(value || "").trim();

  return (
    /^\$?\s*\d{1,3}(,\d{3})*(\.\d{2})?$/.test(text) ||
    /^\$?\s*\d+\.\d{2}$/.test(text)
  );
}

function isSummaryOrTotalRow(text) {
  if (!text) return false;

  return (
    text.includes("subtotal") ||
    text.includes("sub total") ||
    text.includes("invoice total") ||
    text.includes("total") ||
    text.includes("cost") ||
    text.includes("grand total")
  );
}

function detectDocumentType(fields, lineItems, cargoRows, fullText) {
  const text = String(fullText || "").toLowerCase();

  if (text.includes("commercial invoice")) {
    return "commercial_invoice";
  }

  const hasBillOfLadingText =
    text.includes("bill of lading") ||
    text.includes("b/l number") ||
    text.includes("b / l no") ||
    text.includes("b/l no") ||
    text.includes("mbl:") ||
    text.includes("hbl");

  const hasBol = Boolean(fields.bill_of_lading_number?.value);
  const hasCargoRows = cargoRows.length > 0;

  if (hasBillOfLadingText || hasBol || hasCargoRows) {
    return "bill_of_lading";
  }

  if (
    fields.invoice_number?.value ||
    fields.total_value_of_goods?.value ||
    lineItems.length > 0
  ) {
    return "commercial_invoice";
  }

  return "unknown";
}

function validateExtraction(fields, lineItems, cargoRows, documentType) {
  const warnings = [];

  if (!fields.bill_of_lading_number.value && !fields.invoice_number.value) {
    warnings.push("Missing both bill of lading number and invoice number.");
  }

  if (!fields.shipper_name.value) {
    warnings.push("Missing shipper name.");
  }

  if (!fields.consignee_name.value) {
    warnings.push("Missing consignee name.");
  }

  if (documentType === "commercial_invoice" && !fields.total_value_of_goods.value) {
    warnings.push("Commercial invoice is missing total value of goods.");
  }

  if (documentType === "commercial_invoice" && lineItems.length === 0) {
    warnings.push("Commercial invoice has no extracted line items.");
  }

  if (
    documentType === "bill_of_lading" &&
    cargoRows.length === 0 &&
    lineItems.length === 0
  ) {
    warnings.push("Bill of lading has no extracted cargo rows.");
  }

  for (const [key, field] of Object.entries(fields)) {
    if (field.value && field.confidence > 0 && field.confidence < 0.6) {
      warnings.push(`${key} has low confidence and should be reviewed.`);
    }
  }

  const weakLineItems = lineItems.filter((item) => item.row_confidence < 0.55);

  if (weakLineItems.length > 0) {
    warnings.push(`${weakLineItems.length} line item(s) have low confidence.`);
  }

  return warnings;
}

function computeQualityScore(fields, lineItems, cargoRows, documentType) {
  const idScore = Math.max(
    fields.bill_of_lading_number?.confidence || 0,
    fields.invoice_number?.confidence || 0
  );

  const importantScores = [
    idScore,
    fields.shipper_name?.value ? fields.shipper_name.confidence : 0,
    fields.consignee_name?.value ? fields.consignee_name.confidence : 0,
  ];

  if (documentType === "commercial_invoice") {
    importantScores.push(
      fields.total_value_of_goods?.value
        ? fields.total_value_of_goods.confidence
        : 0
    );

    importantScores.push(
      lineItems.length ? average(lineItems.map((item) => item.row_confidence)) : 0
    );
  }

  if (documentType === "bill_of_lading") {
    importantScores.push(
      lineItems.length
        ? average(lineItems.map((item) => item.row_confidence))
        : cargoRows.length
        ? average(cargoRows.map((row) => row.row_confidence))
        : 0
    );
  }

  const score = average(importantScores);

  return Number(score.toFixed(2));
}

function average(values) {
  const nums = values.filter((value) => typeof value === "number" && value > 0);

  if (!nums.length) return 0;

  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function betterField(current, candidate) {
  if (!candidate?.value) return current || emptyField();
  if (!current?.value) return candidate;

  if ((current.confidence || 0) < 0.6) return candidate;
  if (isNoisePartyName(current.value)) return candidate;

  if (candidate.value.length > current.value.length && candidate.confidence >= 0.75) {
    return candidate;
  }

  return current;
}

function postProcessPartyFields(fields) {
  fields.shipper_name.value = cleanPartyName(fields.shipper_name.value);
  fields.consignee_name.value = cleanPartyName(fields.consignee_name.value);

  fields.shipper_address.value = cleanAddress(fields.shipper_address.value);
  fields.consignee_address.value = cleanAddress(fields.consignee_address.value);

  if (
    fields.shipper_name.value &&
    fields.shipper_address.value &&
    fields.shipper_address.value.startsWith(fields.shipper_name.value + " ")
  ) {
    fields.shipper_address.value = fields.shipper_address.value
      .slice(fields.shipper_name.value.length)
      .trim();
  }

  if (
    fields.consignee_name.value &&
    fields.consignee_address.value &&
    fields.consignee_address.value.startsWith(fields.consignee_name.value + " ")
  ) {
    fields.consignee_address.value = fields.consignee_address.value
      .slice(fields.consignee_name.value.length)
      .trim();
  }
}

function cleanPartyName(value) {
  let text = cleanText(value);

  if (!text) return "";

  text = text.replace(/\s+(P\.?\s*O\.?\s*BOX|P\.O\.BOX|BOX)\b.*$/i, "");
  text = text.replace(/\s+(STREET|ST\.|AVENUE|AVE|ROAD|RD\.|CALLE)\b.*$/i, "");

  return cleanText(text);
}

function cleanAddress(value) {
  let text = cleanText(value);

  if (!text) return "";

  text = text.replace(/\s+Attn:.*$/i, "");
  text = text.replace(/\s+Tel:.*?(?=,?\s*SAN JOSE|$)/i, "");
  text = text.replace(/\s+email:.*$/i, "");
  text = text.replace(/\s+Release OK.*$/i, "");
  text = text.replace(/\s+,/g, ",");
  text = text.replace(/,,+/g, ",");

  return cleanText(text);
}

app.use((error, req, res, next) => {
  console.error(error);

  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: error.message });
  }

  res.status(500).json({
    error: error instanceof Error ? error.message : "Unexpected server error.",
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
