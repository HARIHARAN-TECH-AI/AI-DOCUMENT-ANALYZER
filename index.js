const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const axios = require("axios");
const Groq = require("groq-sdk");
const mammoth = require("mammoth");
const FormData = require("form-data");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));

const OCR_API_KEY = process.env.OCR_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const API_KEY = process.env.API_KEY;

const groqClient = new Groq({ apiKey: GROQ_API_KEY });

// --- Auth Middleware ---
function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"];
  if (!key || key !== API_KEY) {
    return res.status(401).json({ status: "error", message: "Unauthorized" });
  }
  next();
}

// --- Static Routes ---
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/index2", (req, res) => {
  res.sendFile(path.join(__dirname, "index2.html"));
});

// --- DOCX Extraction ---
async function extractDocxText(fileBuffer) {
  const result = await mammoth.extractRawText({ buffer: fileBuffer });
  return result.value.trim();
}

// --- OCR.space Extraction (PDF + images) ---
async function ocrFromBase64(fileB64, fileType) {
  const contentType = fileType === "pdf" ? "application/pdf" : "image/jpeg";

  const formData = new FormData();
  formData.append("apikey", OCR_API_KEY);
  formData.append("language", "eng");
  formData.append("isOverlayRequired", "false");
  formData.append("detectOrientation", "true");
  formData.append("isTable", "true");
  formData.append("OCREngine", "2");
  formData.append("base64Image", `data:${contentType};base64,${fileB64}`);

  const response = await axios.post(
    "https://api.ocr.space/parse/image",
    formData,
    {
      headers: formData.getHeaders(),
      timeout: 60000,
    }
  );

  const result = response.data;

  if (result.IsErroredOnProcessing) {
    const errorMsg =
      Array.isArray(result.ErrorMessage)
        ? result.ErrorMessage[0]
        : result.ErrorMessage || "OCR failed";
    throw new Error(`OCR.space error: ${errorMsg}`);
  }

  const parsed = result.ParsedResults || [];
  if (!parsed.length) {
    throw new Error("OCR.space returned no results");
  }

  return parsed.map((p) => p.ParsedText || "").join("\n").trim();
}

// --- Groq AI Analysis ---
async function analyseWithGroq(text) {
  const prompt = `You are a document analysis expert. Analyse the document text below and respond with ONLY a valid JSON object — no markdown, no explanation.

Return exactly this structure:
{
  "summary": "<concise 1-3 sentence summary of the document's purpose and key points>",
  "entities": {
    "names": ["<person names found>"],
    "dates": ["<dates found>"],
    "organizations": ["<company or organisation names found>"],
    "amounts": ["<monetary amounts found, with currency symbols>"]
  },
  "sentiment": "<exactly one of: Positive, Neutral, Negative>"
}

Rules:
- Only include entities actually present in the text. Use [] for categories with none.
- Sentiment should reflect the overall tone of the document.
- Return ONLY the JSON object, nothing else.

Document:
"""
${text.slice(0, 4000)}
"""
`;

  const chat = await groqClient.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [{ role: "user", content: prompt }],
    temperature: 0.1,
    max_tokens: 1024,
  });

  let raw = chat.choices[0].message.content.trim();

  // Strip markdown code fences if present
  if (raw.startsWith("```")) {
    const parts = raw.split("```");
    raw = parts[1] || parts[0];
    if (raw.startsWith("json")) {
      raw = raw.slice(4);
    }
    raw = raw.trim();
  }

  return JSON.parse(raw);
}

// --- Health Check ---
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// --- Document Analyze Route ---
app.post("/api/document-analyze", requireApiKey, async (req, res) => {
  const body = req.body;

  if (!body) {
    return res
      .status(400)
      .json({ status: "error", message: "Request body must be JSON" });
  }

  const fileName = body.fileName || "";
  const fileType = (body.fileType || "").toLowerCase().trim();
  const fileB64 = body.fileBase64 || "";

  if (!fileType || !fileB64) {
    return res
      .status(400)
      .json({ status: "error", message: "fileType and fileBase64 are required" });
  }

  if (!["pdf", "docx", "image"].includes(fileType)) {
    return res
      .status(400)
      .json({ status: "error", message: "fileType must be pdf, docx, or image" });
  }

  let fileBuffer;
  try {
    fileBuffer = Buffer.from(fileB64, "base64");
  } catch {
    return res
      .status(400)
      .json({ status: "error", message: "Invalid base64 encoding" });
  }

  // Step 1: Extract text
  let text;
  try {
    if (fileType === "docx") {
      text = await extractDocxText(fileBuffer);
    } else {
      text = await ocrFromBase64(fileB64, fileType);
    }
  } catch (e) {
    return res
      .status(500)
      .json({ status: "error", message: `Text extraction failed: ${e.message}` });
  }

  if (!text || !text.trim()) {
    return res.status(422).json({
      status: "error",
      message: "No text could be extracted from the document",
    });
  }

  // Step 2: AI Analysis
  let analysis;
  try {
    analysis = await analyseWithGroq(text);
  } catch (e) {
    if (e instanceof SyntaxError) {
      return res
        .status(500)
        .json({ status: "error", message: "AI analysis returned invalid JSON" });
    }
    return res
      .status(500)
      .json({ status: "error", message: `AI analysis failed: ${e.message}` });
  }

  return res.json({
    status: "success",
    fileName: fileName,
    summary: analysis.summary || "",
    entities: analysis.entities || {
      names: [],
      dates: [],
      organizations: [],
      amounts: [],
    },
    sentiment: analysis.sentiment || "Neutral",
  });
});

// --- Start Server ---
const PORT = parseInt(process.env.PORT || "5000", 10);
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});