function requireAdmin(req, res, next) {
  const role = String(req.user?.role || req.user?.account_role || "").toLowerCase();
  const isAdminFlag = Boolean(req.user?.is_admin);
  if (role === "admin" || role === "super_admin" || isAdminFlag) {
    return next();
  }
  return res.status(403).json({ error: "Admin access required" });
}

module.exports = { requireAdmin };