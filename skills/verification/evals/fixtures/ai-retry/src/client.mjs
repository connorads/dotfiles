export async function askModel(baseUrl, prompt) {
  const res = await fetch(`${baseUrl}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  if (!res.ok) {
    throw new Error(`model request failed: ${res.status}`);
  }
  return res.json();
}
