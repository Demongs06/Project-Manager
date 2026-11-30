import mongoose from "mongoose";

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: false, select: false },
  passwordSetupTokenHash: { type: String, select: false },
  passwordSetupExpires: { type: Date, select: false },
  role: { type: String, enum: ["admin", "manager", "lead", "member"], default: "member" },
  managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  leadId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  active: { type: Boolean, default: true },
  tokenVersion: { type: Number, default: 0, select: false }
}, { timestamps: true });

export default mongoose.model("User", userSchema);