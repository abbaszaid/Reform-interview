import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  TextractClient,
  StartDocumentAnalysisCommand,
  GetDocumentAnalysisCommand,
} from "@aws-sdk/client-textract";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const upload = multer({ storage: multer.memoryStorage() });

const s3 = new S3Client({ region: process.env.AWS_REGION });
const textract = new TextractClient({ region: process.env.AWS_REGION });

const queries = [
  { Text: "What is the bill of lading number?", Alias: "bill_of_lading_number" },
  { Text: "What is the B/L number?", Alias: "bill_of_lading_number_alt" },
  { Text: "What is the B/L-AWB number?", Alias: "bill_of_lading_airway_number" },
  { Text: "What is the invoice number?", Alias: "invoice_number" },
  { Text: "What is the document number?", Alias: "document_number" },
  { Text: "Who is the shipper?", Alias: "shipper_name" },
  { Text: "What is the shipper address?", Alias: "shipper_address" },
  { Text: "Who is the consignee?", Alias: "consignee_name" },
  { Text: "What is the consignee address?", Alias: "consignee_address" },
  { Text: "What is the total value of goods?", Alias: "total_value_of_goods" },
  { Text: "What is the invoice total?", Alias: "invoice_total" },
  { Text: "What is the total invoice value?", Alias: "total_invoice_value" },
];

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/api/extract", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No PDF uploaded." });
    }

    const safeName = req.file.originalname.replace(/[^\w.\-]/g, "_");
    const s3Key = `uploads/${Date.now()}-${safeName}`;

    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: s3Key,
        Body: req.file.buffer,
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
        FeatureTypes: ["QUERIES", "TABLES", "FORMS"],
        QueriesConfig: {
          Queries: queries,
        },
      })
    );

    const blocks = await waitForTextract(startResponse.JobId);
    const normalized = normalizeTextract(blocks);

    res.json(normalized);
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: error.message || "Extraction failed.",
    });
  }
});

async function waitForTextract(jobId) {
  let blocks = [];
  let nextToken = undefined;

  while (true) {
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
      blocks.push(...(response.Blocks || []));

      if (response.NextToken) {
        nextToken = response.NextToken;
        continue;
      }

      return blocks;
    }

    await sleep(1500);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTextract(blocks) {
  const byId = new Map(blocks.map((block) => [block.Id, block]));

  const queryAnswers = getQueryAnswers(blocks, byId);

  const fields = {
    bill_of_lading_number: bestOf(queryAnswers, [
      "bill_of_lading_number",
      "bill_of_lading_number_alt",
      "bill_of_lading_airway_number",
    ]),
    invoice_number: bestOf(queryAnswers, ["invoice_number", "document_number"]),
    shipper_name: bestOf(queryAnswers, ["shipper_name"]),
    shipper_address: bestOf(queryAnswers, ["shipper_address"]),
    consignee_name: bestOf(queryAnswers, ["consignee_name"]),
    consignee_address: bestOf(queryAnswers, ["consignee_address"]),
    total_value_of_goods: bestOf(queryAnswers, [
      "total_value_of_goods",
      "invoice_total",
      "total_invoice_value",
    ]),
  };

  const tables = extractTables(blocks, byId);
  const line_items = parseLineItems(tables);

  return {
    fields,
    line_items,
    raw_tables: tables,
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

function fieldFromBlock(block) {
  const box = block.Geometry?.BoundingBox;

  return {
    value: block.Text || "",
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

function bestOf(queryAnswers, aliases) {
  const candidates = aliases.map((alias) => queryAnswers[alias]).filter(Boolean);

  if (!candidates.length) return emptyField();

  return candidates.sort((a, b) => b.confidence - a.confidence)[0];
}

function extractTables(blocks, byId) {
  const tables = [];

  for (const tableBlock of blocks) {
    if (tableBlock.BlockType !== "TABLE") continue;

    const childRel = tableBlock.Relationships?.find((rel) => rel.Type === "CHILD");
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

    const normalizedRows = Object.values(rows).map((row) =>
      row.sort((a, b) => a.col - b.col)
    );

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

function parseLineItems(tables) {
  const items = [];

  for (const table of tables) {
    const headerIndex = table.findIndex((row) => {
      const rowText = row.map((cell) => cell.text).join(" ").toLowerCase();

      return (
        rowText.includes("description") ||
        rowText.includes("commodities") ||
        rowText.includes("model no") ||
        rowText.includes("htsus")
      );
    });

    if (headerIndex === -1) continue;

    const header = table[headerIndex].map((cell) => cell.text.toLowerCase());

    const findCol = (terms) =>
      header.findIndex((headerText) =>
        terms.some((term) => headerText.includes(term))
      );

    const qtyCol = findCol(["qty", "quantity"]);
    const descCol = findCol(["description", "commodities", "model"]);
    const valueCol = findCol(["extended", "extension", "value", "amount", "price"]);
    const htsCol = findCol(["hts", "htsus"]);

    for (const row of table.slice(headerIndex + 1)) {
      const rowText = row.map((cell) => cell.text).join(" ").trim();
      const lower = rowText.toLowerCase();

      if (!rowText) continue;
      if (lower.includes("subtotal") || lower.includes("sub total")) continue;
      if (lower.includes("invoice total") || lower === "total") continue;

      const qty = getCell(row, qtyCol);
      const desc = getCell(row, descCol);
      const value = getCell(row, valueCol);
      const hts = getCell(row, htsCol);

      if (!qty?.text && !desc?.text && !value?.text && !hts?.text) continue;

      items.push({
        quantity: cellToField(qty),
        description: cellToField(desc || row[0]),
        value: cellToField(value),
        hts_code: cellToField(hts),
        row_confidence: average([
          qty?.confidence,
          desc?.confidence,
          value?.confidence,
          hts?.confidence,
        ]),
      });
    }
  }

  return items.slice(0, 30);
}

function getCell(row, index) {
  if (index < 0) return null;
  return row[index] || null;
}

function cellToField(cell) {
  if (!cell) return emptyField();

  return {
    value: cell.text || "",
    confidence: cell.confidence || 0,
    page: cell.page || null,
    bbox: cell.bbox || null,
  };
}

function average(values) {
  const nums = values.filter((value) => typeof value === "number" && value > 0);
  if (!nums.length) return 0;

  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

app.listen(process.env.PORT || 4000, () => {
  console.log(`Server running on http://localhost:${process.env.PORT || 4000}`);
});