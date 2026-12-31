
export const config = {
  runtime: "nodejs"
};

export default async function handler(req, res) {
  const allowedOrigin = "https://linchaexpress.org";
  const origin = req.headers.origin;

  if (origin === allowedOrigin || origin === "https://www.linchaexpress.org") {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  return res.status(501).json({
    error: "Backend image processing setup is the next configuration step."
  });
}
