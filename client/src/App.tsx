import { useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";

import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import "./App.css";

pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

const API_URL = "http://localhost:4000";
const PAGE_WIDTH = 720;

type BBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type ExtractedField = {
  value: string;
  confidence: number;
  page: number | null;
  bbox: BBox | null;
};

type LineItem = {
  quantity: ExtractedField;
  description: ExtractedField;
  value: ExtractedField;
  hts_code: ExtractedField;
  row_confidence: number;
};

type RawTableCell = {
  row: number;
  col: number;
  text: string;
  confidence: number;
  page: number | null;
  bbox: BBox | null;
};

type RawTable = RawTableCell[][];

type ExtractResult = {
  fields: Record<string, ExtractedField>;
  line_items: LineItem[];
  raw_tables: RawTable[];
};
function labelize(key: string) {
  return key.replaceAll("_", " ");
}

function percent(value: number) {
  return `${Math.round((value || 0) * 100)}%`;
}

function confidenceClass(value: number) {
  if (value >= 0.85) return "good";
  if (value >= 0.6) return "medium";
  return "low";
}

export default function App() {
  const [file, setFile] = useState<File | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [result, setResult] = useState<ExtractResult | null>(null);
  const [activeField, setActiveField] = useState<ExtractedField | null>(null);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("");

  async function extractDocument() {
    if (!file) return;

    setLoading(true);
    setStatus("Uploading PDF and running Textract...");
    setResult(null);
    setActiveField(null);

    try {
      const formData = new FormData();
      formData.append("pdf", file);

      const response = await fetch(`${API_URL}/api/extract`, {
        method: "POST",
        body: formData,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Extraction failed.");
      }

      setResult(data);
      setStatus("Extraction complete.");
    } catch (error) {
      console.error(error);
      setStatus(error.message || "Extraction failed.");
    } finally {
      setLoading(false);
    }
  }

  function updateField(key: string, value: string) {
    if (!result) return;

    setResult({
      ...result,
      fields: {
        ...result.fields,
        [key]: {
          ...result.fields[key],
          value,
        },
      },
    });
  }

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <strong>Document Upload Portal</strong>
        </div>

        <input
          type="file"
          accept="application/pdf"
          onChange={(event) => {
            const selected = event.target.files?.[0] || null;
            setFile(selected);
            setResult(null);
            setActiveField(null);
            setStatus("");
          }}
        />

        <button onClick={extractDocument} disabled={!file || loading}>
          {loading ? "Extracting..." : "Extract"}
        </button>

        <span className="status">{status}</span>
      </header>

      <main className="layout">
        <section className="pdfPanel">
          {!file && <p>Upload a PDF to view it.</p>}

          {file && (
            <Document
              file={file}
              onLoadSuccess={({ numPages }) => setNumPages(numPages)}
            >
              {Array.from(new Array(numPages), (_, index) => {
                const pageNumber = index + 1;
                const box =
                  activeField?.page === pageNumber ? activeField.bbox : null;

                return (
                  <div className="pageWrap" key={pageNumber}>
                    <Page pageNumber={pageNumber} width={PAGE_WIDTH} />

                    {box && (
                      <div
                        className="highlight"
                        style={{
                          left: `${box.left * 100}%`,
                          top: `${box.top * 100}%`,
                          width: `${box.width * 100}%`,
                          height: `${box.height * 100}%`,
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </Document>
          )}
        </section>

        <section className="dataPanel">
          <h2>Extracted Data</h2>

          {!result && <p>Upload a PDF and click Extract.</p>}

          {result && (
            <>
              <h3>Required Fields</h3>

              {Object.entries(result.fields).map(([key, field]) => (
                <div className="fieldCard" key={key}>
                  <button
                    className="fieldHeader"
                    onClick={() => setActiveField(field)}
                  >
                    <span className="fieldLabel">{labelize(key)}</span>
                    <span className={`badge ${confidenceClass(field.confidence)}`}>
                      {percent(field.confidence)}
                    </span>
                  </button>

                  <input
                    value={field.value || ""}
                    placeholder="Not found"
                    onChange={(event) => updateField(key, event.target.value)}
                  />

                  <div className="hint">
                    {field.bbox
                      ? "Click field name to highlight source."
                      : "No source box found."}
                  </div>
                </div>
              ))}

              <h3>Line Items</h3>

              {result.line_items.length ? (
                result.line_items.map((item, index) => (
                  <div
                    className="itemCard"
                    key={index}
                    onClick={() =>
                      setActiveField(
                        item.description.bbox
                          ? item.description
                          : item.value.bbox
                          ? item.value
                          : item.quantity
                      )
                    }
                  >
                    <div>
                      <b>Quantity:</b> {item.quantity.value || "-"}
                    </div>
                    <div>
                      <b>Description:</b> {item.description.value || "-"}
                    </div>
                    <div>
                      <b>Value:</b> {item.value.value || "-"}
                    </div>
                    <div>
                      <b>HTS Code:</b> {item.hts_code.value || "-"}
                    </div>
                    <div>
                      <b>Confidence:</b> {percent(item.row_confidence)}
                    </div>
                  </div>
                ))
              ) : (
                <p>No line items parsed. Review the PDF manually.</p>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}