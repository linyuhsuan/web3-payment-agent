import "dotenv/config";
import express from "express";
import cors from "cors";
import { errorMiddleware } from "./middleware/errors";
import balancesRouter from "./routes/balances";
import agentRouter from "./routes/agent";
import sessionRouter from "./routes/session";
import authRouter from "./routes/auth";
import paymentsRouter from "./routes/payments";

const app = express();
const PORT = process.env.PORT || 3001;

// 部署在 Cloud Run 等反向代理後面時，rate limit 才能取得真實的使用者 IP
app.set("trust proxy", 1);

const allowedOrigins = (process.env.CORS_ORIGIN ?? "http://localhost:5173")
  .split(",")
  .map((o) => o.trim());

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "100kb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.use("/api/auth", authRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/balances", balancesRouter);
app.use("/api/agent", agentRouter);
app.use("/api/session", sessionRouter);

app.use(errorMiddleware);

app.listen(PORT, () => {
  console.log(`[backend] Server running at http://localhost:${PORT}`);
});
