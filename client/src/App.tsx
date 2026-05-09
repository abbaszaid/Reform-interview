import { useMemo, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import "./App.css";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "http://localhost:4000";

type BoundingBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type ExtractedField = {
  value: string;
  confidence: number;
  page: number | null;
  bbox: BoundingBox | null;
  parsed_value?: number | null;
  raw_value?: string;
};

type LineItem = {
  quantity: ExtractedField;
  description: ExtractedField;
  value: ExtractedField;
  hts_code: ExtractedField;
  row_confidence: number;
};

type ExtractResult = {
  document_type: string;
  quality_score: number;
  fields: Record<string, ExtractedField>;
  line_items: LineItem[];
  cargo_rows?: unknown[];
  warnings: string[];
  extraction_metadata?: {
    original_file_name?: string | null;
    pages?: number | null;
    textract_features?: string[];
    raw_table_count?: number;
    line_item_count?: number;
    cargo_row_count?: number;
  };
};

type ReviewedLineItem = {
  quantity: number | null;
  description: string;
  value: number | null;
  hts_code: string | null;
};

type ReviewedOutput = {
  document_type: string;
  bill_of_lading_number: string | null;
  invoice_number: string | null;
  shipper_name: string | null;
  shipper_address: string | null;
  consignee_name: string | null;
  consignee_address: string | null;
  line_items: ReviewedLineItem[];
  total_value_of_goods: number | null;
};

type HighlightTarget = {
  page: number;
  bbox: BoundingBox;
  label: string;
};

const fieldLabels: Array<{
  key: keyof Omit<ReviewedOutput, "line_items" | "document_type">;
  label: string;
  type: "text" | "money";
}> = [
  {
    key: "bill_of_lading_number",
    label: "Bill of Lading Number",
    type: "text",
  },
  {
    key: "invoice_number",
    label: "Invoice Number",
    type: "text",
  },
  {
    key: "shipper_name",
    label: "Shipper Name",
    type: "text",
  },
  {
    key: "shipper_address",
    label: "Shipper Address",
    type: "text",
  },
  {
    key: "consignee_name",
    label: "Consignee Name",
    type: "text",
  },
  {
    key: "consignee_address",
    label: "Consignee Address",
    type: "text",
  },
  {
    key: "total_value_of_goods",
    label: "Total Value of Goods",
    type: "money",
  },
];

function App() {
  const [file, setFile] = useState<File | null>(null);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [numPages, setNumPages] = useState<number>(0);

  const [result, setResult] = useState<ExtractResult | null>(null);
  const [reviewed, setReviewed] = useState<ReviewedOutput | null>(null);

  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("Upload a PDF to begin.");
  const [selectedHighlight, setSelectedHighlight] =
    useState<HighlightTarget | null>(null);

  const needsReview = useMemo(() => {
    if (!result) return [];
    return buildNeedsReview(result);
  }, [result]);

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const selectedFile = event.target.files?.[0];

    if (!selectedFile) return;

    if (fileUrl) {
      URL.revokeObjectURL(fileUrl);
    }

    setFile(selectedFile);
    setFileUrl(URL.createObjectURL(selectedFile));
    setResult(null);
    setReviewed(null);
    setSelectedHighlight(null);
    setStatus(`Selected ${selectedFile.name}`);
  }

  async function handleExtract() {
    if (!file) {
      setStatus("Please choose a PDF first.");
      return;
    }

    setLoading(true);
    setStatus("Extracting with AWS Textract...");

    try {
      const formData = new FormData();
      formData.append("pdf", file);

      const response = await fetch(`${API_BASE_URL}/api/extract`, {
        method: "POST",
        body: formData,
      });

      const data = (await response.json()) as ExtractResult | { error: string };

      if (!response.ok || "error" in data) {
        throw new Error("error" in data ? data.error : "Extraction failed.");
      }

      setResult(data);
      setReviewed(toReviewedOutput(data));
      setStatus("Extraction complete. Review and edit the results.");
    } catch (error) {
      console.error(error);
      setStatus(error instanceof Error ? error.message : "Extraction failed.");
    } finally {
      setLoading(false);
    }
  }

  function updateReviewedField<
    K extends keyof Omit<ReviewedOutput, "line_items" | "document_type">
  >(key: K, value: ReviewedOutput[K]) {
    setReviewed((previous) => {
      if (!previous) return previous;

      return {
        ...previous,
        [key]: value,
      };
    });
  }

  function updateLineItem(
    index: number,
    key: keyof ReviewedLineItem,
    value: string
  ) {
    setReviewed((previous) => {
      if (!previous) return previous;

      const nextItems = [...previous.line_items];
      const currentItem = nextItems[index];

      if (!currentItem) return previous;

      if (key === "quantity") {
        nextItems[index] = {
          ...currentItem,
          quantity: parseQuantityValue(value),
        };
      } else if (key === "value") {
        nextItems[index] = {
          ...currentItem,
          value: parseMoneyValue(value),
        };
      } else if (key === "hts_code") {
        nextItems[index] = {
          ...currentItem,
          hts_code: emptyToNull(value),
        };
      } else {
        nextItems[index] = {
          ...currentItem,
          description: value,
        };
      }

      return {
        ...previous,
        line_items: nextItems,
      };
    });
  }

  function addLineItem() {
    setReviewed((previous) => {
      if (!previous) return previous;

      return {
        ...previous,
        line_items: [
          ...previous.line_items,
          {
            quantity: null,
            description: "",
            value: null,
            hts_code: null,
          },
        ],
      };
    });
  }

  function removeLineItem(index: number) {
    setReviewed((previous) => {
      if (!previous) return previous;

      return {
        ...previous,
        line_items: previous.line_items.filter((_, itemIndex) => {
          return itemIndex !== index;
        }),
      };
    });
  }

  function focusField(label: string, field?: ExtractedField) {
    if (field?.bbox && field.page) {
      setSelectedHighlight({
        label,
        page: field.page,
        bbox: field.bbox,
      });
    } else {
      setSelectedHighlight(null);
    }
  }

  async function copyReviewedJson() {
    if (!reviewed) return;

    await navigator.clipboard.writeText(JSON.stringify(reviewed, null, 2));
    setStatus("Reviewed JSON copied to clipboard.");
  }

  function downloadReviewedJson() {
    if (!reviewed) return;

    const blob = new Blob([JSON.stringify(reviewed, null, 2)], {
      type: "application/json",
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = "reviewed-extraction.json";
    link.click();

    URL.revokeObjectURL(url);
    setStatus("Reviewed JSON downloaded.");
  }

  return (
    <div className="app-shell">
      <header className="hero">
        <div>
          <p className="eyebrow">Document Extraction Portal</p>
          <h1>Freight document review workspace</h1>
          <p className="subtitle">
            Upload a PDF, extract structured data, review low-confidence fields,
            edit results, and export clean JSON for operations workflows.
          </p>
        </div>

        <div className="hero-card">
          <span className="hero-metric">
            {result ? Math.round(result.quality_score * 100) : "--"}%
          </span>
          <span className="hero-label">Quality score</span>
        </div>
      </header>

      <section className="upload-bar">
        <div className="file-picker">
          <label htmlFor="pdf-upload">Choose PDF</label>
          <input
            id="pdf-upload"
            type="file"
            accept="application/pdf"
            onChange={handleFileChange}
          />
          <span>{file?.name || "No file selected"}</span>
        </div>

        <button
          className="primary-button"
          onClick={handleExtract}
          disabled={!file || loading}
        >
          {loading ? "Extracting..." : "Extract Data"}
        </button>

        <p className="status-text">{status}</p>
      </section>

      <main className="workspace">
        <section className="left-pane">
          <div className="panel pdf-panel">
            <div className="panel-header">
              <div>
                <h2>PDF Viewer</h2>
                <p>
                  Click extracted fields on the right to highlight their source
                  on the PDF when coordinates are available.
                </p>
              </div>

              {selectedHighlight && (
                <span className="active-highlight-pill">
                  Highlighting: {selectedHighlight.label}
                </span>
              )}
            </div>

            {!fileUrl ? (
              <div className="empty-state">Upload a PDF to preview it here.</div>
            ) : (
              <div className="pdf-scroll">
                <Document
                  file={fileUrl}
                  onLoadSuccess={(pdf) => setNumPages(pdf.numPages)}
                  loading={<div className="empty-state">Loading PDF...</div>}
                  error={
                    <div className="empty-state">
                      Could not render PDF preview.
                    </div>
                  }
                >
                  {Array.from({ length: numPages }, (_, index) => {
                    const pageNumber = index + 1;
                    const shouldHighlight =
                      selectedHighlight?.page === pageNumber;

                    return (
                      <div className="pdf-page-wrapper" key={pageNumber}>
                        <div className="pdf-page-label">Page {pageNumber}</div>

                        <div className="pdf-page-shell">
                          <Page
                            pageNumber={pageNumber}
                            width={720}
                            renderAnnotationLayer
                            renderTextLayer
                          />

                          {shouldHighlight && selectedHighlight && (
                            <div
                              className="pdf-highlight"
                              style={{
                                left: `${selectedHighlight.bbox.left * 100}%`,
                                top: `${selectedHighlight.bbox.top * 100}%`,
                                width: `${
                                  selectedHighlight.bbox.width * 100
                                }%`,
                                height: `${
                                  selectedHighlight.bbox.height * 100
                                }%`,
                              }}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </Document>
              </div>
            )}
          </div>
        </section>

        <section className="right-pane">
          {result && (
            <section className="panel summary-panel">
              <div className="panel-header">
                <div>
                  <h2>Extraction Summary</h2>
                  <p>Machine output normalized into the required schema.</p>
                </div>
              </div>

              <div className="summary-grid">
                <SummaryItem
                  label="Document Type"
                  value={formatDocumentType(result.document_type)}
                />
                <SummaryItem
                  label="Quality Score"
                  value={`${Math.round(result.quality_score * 100)}%`}
                />
                <SummaryItem
                  label="Line Items"
                  value={String(result.line_items.length)}
                />
                <SummaryItem
                  label="Pages"
                  value={String(result.extraction_metadata?.pages ?? "--")}
                />
              </div>
            </section>
          )}

          {result && (
            <section className="needs-review-panel">
              <div className="needs-review-header">
                <div>
                  <h2>Needs Review</h2>
                  <p>Fields that are missing, low-confidence, or suspicious.</p>
                </div>

                <span>{needsReview.length} item(s)</span>
              </div>

              {needsReview.length === 0 ? (
                <p className="success-text">No obvious issues found.</p>
              ) : (
                <ul>
                  {needsReview.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {result && reviewed && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Reviewed Fields</h2>
                  <p>Edit values before exporting reviewed JSON.</p>
                </div>
              </div>

              <div className="field-list">
                {fieldLabels.map((field) => {
                  const source = result.fields[field.key];

                  return (
                    <EditableField
                      key={field.key}
                      label={field.label}
                      source={source}
                      value={reviewed[field.key]}
                      onFocus={() => focusField(field.label, source)}
                      onChange={(value) => {
                        if (field.type === "money") {
                          updateReviewedField(
                            field.key,
                            parseMoneyValue(value)
                          );
                        } else {
                          updateReviewedField(field.key, emptyToNull(value));
                        }
                      }}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {result && reviewed && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Reviewed Line Items</h2>
                  <p>
                    Edit quantities, descriptions, values, and HTS codes before
                    export.
                  </p>
                </div>

                <button className="secondary-button" onClick={addLineItem}>
                  Add Item
                </button>
              </div>

              <div className="line-items-table">
                <div className="line-item-header">
                  <span>Qty</span>
                  <span>Description</span>
                  <span>Value</span>
                  <span>HTS Code</span>
                  <span>Review</span>
                </div>

                {reviewed.line_items.map((item, index) => {
                  const sourceItem = result.line_items[index];

                  return (
                    <div className="line-item-row" key={index}>
                      <input
                        value={item.quantity ?? ""}
                        onFocus={() =>
                          focusField(
                            `Line item ${index + 1} quantity`,
                            sourceItem?.quantity
                          )
                        }
                        onChange={(event) =>
                          updateLineItem(index, "quantity", event.target.value)
                        }
                      />

                      <textarea
                        value={item.description}
                        onFocus={() =>
                          focusField(
                            `Line item ${index + 1} description`,
                            sourceItem?.description
                          )
                        }
                        onChange={(event) =>
                          updateLineItem(
                            index,
                            "description",
                            event.target.value
                          )
                        }
                      />

                      <input
                        value={item.value ?? ""}
                        onFocus={() =>
                          focusField(
                            `Line item ${index + 1} value`,
                            sourceItem?.value
                          )
                        }
                        onChange={(event) =>
                          updateLineItem(index, "value", event.target.value)
                        }
                      />

                      <input
                        value={item.hts_code ?? ""}
                        onFocus={() =>
                          focusField(
                            `Line item ${index + 1} HTS code`,
                            sourceItem?.hts_code
                          )
                        }
                        onChange={(event) =>
                          updateLineItem(index, "hts_code", event.target.value)
                        }
                      />

                      <div className="line-item-actions">
                        <span
                          className={`confidence ${getConfidenceClass(
                            sourceItem?.row_confidence ?? 0
                          )}`}
                        >
                          {Math.round((sourceItem?.row_confidence ?? 0) * 100)}
                          %
                        </span>

                        <button
                          className="ghost-button"
                          onClick={() => removeLineItem(index)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {reviewed && (
            <section className="panel export-panel">
              <div className="panel-header">
                <div>
                  <h2>Reviewed JSON</h2>
                  <p>
                    Clean final output after human review. This is the payload an
                    ops team could send downstream.
                  </p>
                </div>
              </div>

              <div className="button-row">
                <button onClick={copyReviewedJson}>Copy JSON</button>
                <button onClick={downloadReviewedJson}>Download JSON</button>
              </div>

              <pre className="json-preview">
                {JSON.stringify(reviewed, null, 2)}
              </pre>
            </section>
          )}
        </section>
      </main>
    </div>
  );
}

function EditableField({
  label,
  source,
  value,
  onChange,
  onFocus,
}: {
  label: string;
  source?: ExtractedField;
  value: string | number | null;
  onChange: (value: string) => void;
  onFocus: () => void;
}) {
  const confidence = source?.confidence ?? 0;

  return (
    <div className="field-card" onClick={onFocus}>
      <div className="field-header">
        <label>{label}</label>
        <span className={`confidence ${getConfidenceClass(confidence)}`}>
          {Math.round(confidence * 100)}%
        </span>
      </div>

      <input
        value={value ?? ""}
        onFocus={onFocus}
        onChange={(event) => onChange(event.target.value)}
        placeholder={`Enter ${label.toLowerCase()}`}
      />

      <div className="source-value">
        <span>Extracted:</span> {source?.value || "Not found"}
      </div>

      {!source?.bbox && (
        <div className="source-note">
          No exact highlight available for this field.
        </div>
      )}
    </div>
  );
}

function SummaryItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="summary-item">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function toReviewedOutput(result: ExtractResult): ReviewedOutput {
  return {
    document_type: result.document_type,
    bill_of_lading_number: emptyToNull(
      result.fields.bill_of_lading_number?.value
    ),
    invoice_number: emptyToNull(result.fields.invoice_number?.value),
    shipper_name: emptyToNull(result.fields.shipper_name?.value),
    shipper_address: emptyToNull(result.fields.shipper_address?.value),
    consignee_name: emptyToNull(result.fields.consignee_name?.value),
    consignee_address: emptyToNull(result.fields.consignee_address?.value),
    line_items: result.line_items.map((item) => ({
      quantity: parseQuantityValue(item.quantity?.value),
      description: item.description?.value || "",
      value: parseMoneyValue(item.value?.value),
      hts_code: emptyToNull(item.hts_code?.value),
    })),
    total_value_of_goods: parseMoneyValue(
      result.fields.total_value_of_goods?.value
    ),
  };
}

function buildNeedsReview(result: ExtractResult): string[] {
  const reviewItems: string[] = [];

  for (const warning of result.warnings || []) {
    reviewItems.push(warning);
  }

  for (const [key, field] of Object.entries(result.fields)) {
    if (!field.value) {
      if (isOptionalEmptyField(result.document_type, key)) continue;
      reviewItems.push(`${formatFieldName(key)} is missing.`);
    } else if (field.confidence > 0 && field.confidence < 0.6) {
      reviewItems.push(`${formatFieldName(key)} has low confidence.`);
    }
  }

  result.line_items.forEach((item, index) => {
    if (item.row_confidence < 0.55) {
      reviewItems.push(`Line item ${index + 1} has low confidence.`);
    }

    if (!item.description?.value) {
      reviewItems.push(`Line item ${index + 1} is missing description.`);
    }
  });

  return [...new Set(reviewItems)];
}

function isOptionalEmptyField(documentType: string, key: string) {
  if (documentType === "bill_of_lading") {
    return key === "invoice_number" || key === "total_value_of_goods";
  }

  return key === "bill_of_lading_number";
}

function emptyToNull(value?: string): string | null {
  const clean = String(value || "").trim();
  return clean ? clean : null;
}

function parseMoneyValue(value?: string | number | null): number | null {
  if (value === null || value === undefined || value === "") return null;

  const parsed = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseQuantityValue(value?: string | number | null): number | null {
  if (value === null || value === undefined || value === "") return null;

  const parsed = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function getConfidenceClass(confidence: number) {
  if (confidence >= 0.85) return "high";
  if (confidence >= 0.6) return "medium";
  return "low";
}

function formatFieldName(key: string) {
  return key
    .replaceAll("_", " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatDocumentType(type: string) {
  return type
    .replaceAll("_", " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export default App;