import jwt from "jsonwebtoken";
import User from "../models/User.js";

export async function requireAuth(req, res, next) {
  try {
    const token = req.cookies.pm_token || req.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ message: "Please sign in." });
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"], issuer: "project-manager-api", audience: "project-manager-web" });
    const user = await User.findById(payload.sub);
    if (!user || !user.active || payload.ver !== user.tokenVersion) return res.status(401).json({ message: "Account unavailable or session expired." });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ message: "Session expired. Please sign in again." });
  }
}

export function allowRoles(...roles) {
  return (req, res, next) => roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ message: "You do not have permission to do that." });
}
export function csrfProtection(allowedOrigins) {
  return (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    if (req.cookies?.pm_token) {
      const origin = req.get("origin");
      if (!origin || !allowedOrigins.includes(origin)) {
        return res.status(403).json({ message: "Request origin is not allowed." });
      }
    }
    next();
  };
}
