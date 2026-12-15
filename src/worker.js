const HAVERSINE_RADIUS_METERS = 15;

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function hammingDistanceHex(h1, h2) {
  if (!h1 || !h2 || h1.length !== h2.length) return 64;
  let dist = 0;
  for (let i = 0; i < h1.length; i++) {
    let xor = parseInt(h1[i], 16) ^ parseInt(h2[i], 16);
    while (xor) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

function base64ToUint8Array(dataUrl) {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) throw new Error("Invalid base64 media payload");
  const contentType = match[1];
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { contentType, bytes, rawBase64: match[2] };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Non-API routes fall back to static assets (public/index.html)
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      // 1. Serve uploaded photos from Cloudflare R2
      if (request.method === "GET" && url.pathname.startsWith("/api/media/")) {
        const key = url.pathname.replace("/api/media/", "");
        const object = await env.MEDIA_BUCKET.get(key);
        if (!object) return new Response("Media not found", { status: 404 });
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
        return new Response(object.body, { headers });
      }

      // 2. List all active civic issues + attached media + leaderboard
      if (request.method === "GET" && url.pathname === "/api/issues") {
        const { results: issues } = await env.DB.prepare(
          `SELECT i.*,
            (SELECT '/api/media/' || m.r2_key FROM issue_media m WHERE m.issue_id = i.id ORDER BY m.created_at DESC LIMIT 1) AS image_url
           FROM issues i ORDER BY i.created_at DESC LIMIT 500`
        ).all();

        const { results: leaders } = await env.DB.prepare(
          `SELECT username, karma FROM users ORDER BY karma DESC LIMIT 10`
        ).all();

        return Response.json({ issues, leaders });
      }

      // 3. Zero-PII Account Signup / Login / Seed Phrase Recovery
      if (request.method === "POST" && url.pathname === "/api/auth") {
        const { action, username, passwordHash, recoveryHash, newPasswordHash } = await request.json();
        const cleanUser = (username || "").trim().toLowerCase();
        if (cleanUser.length < 3) {
          return Response.json({ error: "Username must be at least 3 characters" }, { status: 400 });
        }

        if (action === "signup") {
          const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(cleanUser).first();
          if (existing) return Response.json({ error: "Username already taken" }, { status: 409 });
          const id = crypto.randomUUID();
          await env.DB.prepare(
            "INSERT INTO users (id, username, password_hash, recovery_hash, karma) VALUES (?, ?, ?, ?, 10)"
          ).bind(id, cleanUser, passwordHash, recoveryHash).run();
          return Response.json({ user: { id, username: cleanUser, karma: 10 } });
        }

        if (action === "login") {
          const user = await env.DB.prepare(
            "SELECT id, username, karma FROM users WHERE username = ? AND password_hash = ?"
          ).bind(cleanUser, passwordHash).first();
          if (!user) return Response.json({ error: "Invalid username or password" }, { status: 401 });
          return Response.json({ user });
        }

        if (action === "recover") {
          const user = await env.DB.prepare(
            "SELECT id, username, karma FROM users WHERE username = ? AND recovery_hash = ?"
          ).bind(cleanUser, recoveryHash).first();
          if (!user) return Response.json({ error: "Invalid 12-word recovery phrase" }, { status: 401 });
          await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
            .bind(newPasswordHash, user.id).run();
          return Response.json({ user });
        }
      }

      // 4. Gemini Vision ML Proxy (Hides GEMINI_API_KEY on Cloudflare)
      if (request.method === "POST" && url.pathname === "/api/analyze") {
        if (!env.GEMINI_API_KEY) {
          return Response.json({ error: "GEMINI_API_KEY secret not configured in Cloudflare" }, { status: 503 });
        }
        const { imageDataUrl } = await request.json();
        const { contentType, rawBase64 } = base64ToUint8Array(imageDataUrl);

        const prompt = `Analyze this street image for a civic hazard tracker. Return ONLY valid JSON matching:
{"valid": boolean, "category": "pothole" | "garbage_bin" | "none", "sub_type": "shallow" | "deep_hazard" | "road_collapse" | "full" | "broken" | "missing", "severity": "low" | "medium" | "high" | "critical", "estimated_size_cm": number, "confidence": number, "summary": "short 12-word description"}`;

        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: contentType, data: rawBase64 } }
                ]
              }],
              generationConfig: { responseMimeType: "application/json" }
            })
          }
        );

        const geminiJson = await geminiRes.json();
        const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        return Response.json(JSON.parse(rawText));
      }

      // 5. Submit Issue or Merge Confirmation (Enforces Mandatory Media + 2-Stage Deduplication)
      if (request.method === "POST" && url.pathname === "/api/issues") {
        const body = await request.json();
        const {
          category, sub_type, severity, lat, lng, description,
          estimated_size_cm, ml_confidence, imageDataUrl, dhash,
          username, forceMergeIssueId
        } = body;

        if (!imageDataUrl || !dhash) {
          return Response.json({ error: "Photo or video frame is strictly required." }, { status: 400 });
        }

        // Stage A: Perceptual dHash Exact/Near-Duplicate Image Spam Check
        const { results: recentHashes } = await env.DB.prepare(
          "SELECT issue_id, dhash FROM issue_media ORDER BY created_at DESC LIMIT 300"
        ).all();
        for (const row of recentHashes) {
          if (hammingDistanceHex(dhash, row.dhash) <= 5) {
            return Response.json(
              { error: "Duplicate photo detected! Please take a fresh photo of the hazard.", duplicateIssueId: row.issue_id },
              { status: 409 }
            );
          }
        }

        // Stage B: 15m Spatial Deduplication Check (Bounding box pre-filter -> Haversine)
        const latDelta = 0.0002; // ~22m
        const lngDelta = 0.00025;
        const { results: nearbyCandidates } = await env.DB.prepare(
          `SELECT * FROM issues
           WHERE category = ? AND status != 'resolved'
             AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`
        ).bind(category, lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta).all();

        let targetIssue = null;
        if (forceMergeIssueId) {
          targetIssue = nearbyCandidates.find((c) => c.id === forceMergeIssueId) || null;
        } else {
          for (const candidate of nearbyCandidates) {
            const dist = haversineMeters(lat, lng, candidate.lat, candidate.lng);
            if (dist <= HAVERSINE_RADIUS_METERS) {
              return Response.json({
                requiresConfirmationMerge: true,
                distanceMeters: Math.round(dist),
                existingIssue: candidate
              }, { status: 200 });
            }
          }
        }

        // Upload verified media bytes to Cloudflare R2
        const { contentType, bytes } = base64ToUint8Array(imageDataUrl);
        const ext = contentType.includes("png") ? "png" : "jpg";
        const issueId = targetIssue ? targetIssue.id : crypto.randomUUID();
        const r2Key = `${category}/${issueId}/${crypto.randomUUID()}.${ext}`;

        await env.MEDIA_BUCKET.put(r2Key, bytes, {
          httpMetadata: { contentType }
        });

        const reporter = username || "anonymous";

        if (targetIssue) {
          // Weighted centroid coordinate refinement + confirmation increment
          const count = targetIssue.confirmation_count + 1;
          const refinedLat = (targetIssue.lat * targetIssue.confirmation_count + lat) / count;
          const refinedLng = (targetIssue.lng * targetIssue.confirmation_count + lng) / count;

          await env.DB.prepare(
            "UPDATE issues SET confirmation_count = ?, lat = ?, lng = ?, status = 'verified' WHERE id = ?"
          ).bind(count, refinedLat, refinedLng, issueId).run();
        } else {
          await env.DB.prepare(
            `INSERT INTO issues (id, category, sub_type, severity, lat, lng, description, estimated_size_cm, ml_confidence, reported_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            issueId, category, sub_type, severity || "medium", lat, lng,
            description || "", estimated_size_cm || 0, ml_confidence || 0, reporter
          ).run();
        }

        await env.DB.prepare(
          `INSERT INTO issue_media (id, issue_id, r2_key, content_type, dhash, uploaded_by)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(crypto.randomUUID(), issueId, r2Key, contentType, dhash, reporter).run();

        if (username) {
          await env.DB.prepare("UPDATE users SET karma = karma + 15 WHERE username = ?")
            .bind(username.toLowerCase()).run();
        }

        return Response.json({
          success: true,
          merged: Boolean(targetIssue),
          issueId,
          imageUrl: `/api/media/${r2Key}`
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      return Response.json({ error: err.message || "Server error" }, { status: 500 });
    }
  }
};