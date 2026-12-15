(function () {
  "use strict";

  var DEFAULT_CENTER = [41.9981, 21.4254];
  var SUB_TYPES = {
    pothole: [
      { value: "shallow", label: "Shallow Surface Damage" },
      { value: "deep_hazard", label: "Deep Tire/Axle Hazard" },
      { value: "road_collapse", label: "Major Road Collapse / Sinkhole" }
    ],
    garbage_bin: [
      { value: "full", label: "Left Full / Overflowing" },
      { value: "broken", label: "Broken Lid / Damaged Bin" },
      { value: "missing", label: "Missing Bin from Spot" }
    ]
  };

  var SEED_WORDLIST = [
    "asphalt","beacon","bridge","canyon","cedar","civic","cobalt","compass",
    "corner","crater","curb","delta","detour","driver","ember","falcon",
    "granite","gravel","harbor","hazard","helmet","horizon","lantern","marble",
    "meadow","meridian","meteor","mirror","mountain","nebula","orbit","pavement",
    "pebble","pillar","pioneer","planet","plaza","pocket","quartz","radar",
    "raven","ridge","river","rocket","saddle","safari","shadow","shield",
    "signal","silver","skyline","summit","sunrise","thunder","timber","transit",
    "tunnel","valley","vardar","velvet","vertex","voyage","walnut","zenith"
  ];

  var map = null;
  var markersLayer = null;
  var draftPinMarker = null;
  var darkMapEnabled = true;

  var allIssues = [];
  var allLeaders = [];
  var activeFilter = "all";

  var currentUser = null;
  try {
    currentUser = JSON.parse(localStorage.getItem("ddd_user") || "null");
  } catch (e) {
    currentUser = null;
  }

  var userCoords = { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1] };
  var capturedDataUrl = null;
  var capturedDHash = null;
  var detectedMLConfidence = 0;
  var reportStream = null;

  var authMode = "login";
  var pendingSignupPhrase = "";

  var arStream = null;
  var arHeading = 0;
  var arRulerActive = false;
  var arTapPoints = [];

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    var div = document.createElement("div");
    div.textContent = String(str == null ? "" : str);
    return div.innerHTML.split('"').join("&quot;");
  }

  function formatLabel(raw) {
    return String(raw || "").split("_").join(" ");
  }

  async function sha256Hex(text) {
    var buf = new TextEncoder().encode(text);
    var hashBuf = await crypto.subtle.digest("SHA-256", buf);
    var arr = Array.from(new Uint8Array(hashBuf));
    var out = "";
    for (var i = 0; i < arr.length; i++) {
      out += arr[i].toString(16).padStart(2, "0");
    }
    return out;
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    var R = 6371000;
    var toRad = function (d) { return (d * Math.PI) / 180; };
    var dLat = toRad(lat2 - lat1);
    var dLon = toRad(lon2 - lon1);
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDegrees(lat1, lon1, lat2, lon2) {
    var toRad = function (d) { return (d * Math.PI) / 180; };
    var toDeg = function (r) { return (r * 180) / Math.PI; };
    var dLon = toRad(lon2 - lon1);
    var y = Math.sin(dLon) * Math.cos(toRad(lat2));
    var x =
      Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  function compute64BitDHashFromImage(imgEl) {
    var canvas = $("workCanvas");
    var ctx = canvas.getContext("2d", { willReadFrequently: true });
    canvas.width = 9;
    canvas.height = 8;
    ctx.drawImage(imgEl, 0, 0, 9, 8);
    var data = ctx.getImageData(0, 0, 9, 8).data;

    var gray = [];
    for (var i = 0; i < data.length; i += 4) {
      gray.push(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    }

    var bits = "";
    for (var y = 0; y < 8; y++) {
      for (var x = 0; x < 8; x++) {
        bits += gray[y * 9 + x] < gray[y * 9 + x + 1] ? "1" : "0";
      }
    }

    var hex = "";
    for (var j = 0; j < 64; j += 4) {
      hex += parseInt(bits.slice(j, j + 4), 2).toString(16);
    }
    return hex;
  }

  function compressToJpegDataUrl(sourceEl, srcWidth, srcHeight) {
    var MAX_DIM = 1024;
    var w = srcWidth;
    var h = srcHeight;
    if (w > MAX_DIM || h > MAX_DIM) {
      var ratio = Math.min(MAX_DIM / w, MAX_DIM / h);
      w = Math.round(w * ratio);
      h = Math.round(h * ratio);
    }
    var canvas = $("workCanvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(sourceEl, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.82);
  }

  function toggleMapTheme() {
    darkMapEnabled = !darkMapEnabled;
    $("map").classList.toggle("dark-tiles", darkMapEnabled);
    $("btnThemeToggle").textContent = darkMapEnabled ? "Dark Map" : "Street Map";
  }

  function locateUser(fly) {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        userCoords = {
          lat: Number(pos.coords.latitude.toFixed(6)),
          lng: Number(pos.coords.longitude.toFixed(6))
        };
        $("inputLat").value = userCoords.lat;
        $("inputLng").value = userCoords.lng;
        if (fly && map) map.flyTo([userCoords.lat, userCoords.lng], 17);
      },
      function () {},
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }

  async function fetchIssuesFromServer() {
    try {
      var res = await fetch("/api/issues");
      if (!res.ok) throw new Error("HTTP " + res.status);
      var data = await res.json();
      allIssues = Array.isArray(data.issues) ? data.issues : [];
      allLeaders = Array.isArray(data.leaders) ? data.leaders : [];
    } catch (err) {
      console.warn("API fetch notice:", err.message);
      allIssues = [];
      allLeaders = [];
    }
    renderMapAndFeed();
    renderLeaderboard();
  }

  function setFilter(category) {
    activeFilter = category;
    var chips = document.querySelectorAll(".filter-chip");
    for (var i = 0; i < chips.length; i++) {
      chips[i].className = "filter-chip px-3 py-1 rounded-full bg-slate-800 text-slate-300 hover:bg-slate-700 font-medium";
    }
    var activeBtn = $("filter-" + category);
    if (activeBtn) {
      activeBtn.className = "filter-chip px-3 py-1 rounded-full bg-amber-500 text-slate-950 font-bold";
    }
    renderMapAndFeed();
  }

  function renderMapAndFeed() {
    if (!markersLayer) return;
    markersLayer.clearLayers();

    var filtered = allIssues.filter(function (item) {
      return activeFilter === "all" || item.category === activeFilter;
    });
    $("issueCountBadge").textContent = String(filtered.length);

    var feedEl = $("feedContainer");
    if (filtered.length === 0) {
      feedEl.innerHTML =
        '<div class="p-6 text-center text-slate-400 space-y-2">' +
        '<p class="text-sm font-bold text-slate-300">No reports in this view yet</p>' +
        "<p>Tap <strong>+ Report Hazard</strong> to snap the first verified street photo.</p></div>";
      return;
    }

    feedEl.innerHTML = "";
    filtered.forEach(function (issue) {
      var isPothole = issue.category === "pothole";
      var bgColor = isPothole ? "#ef4444" : "#10b981";
      var symbol = isPothole ? "P" : "B";

      var icon = L.divIcon({
        className: "",
        html: '<div class="custom-pin" style="width:30px;height:30px;background:' + bgColor + ';color:#fff;">' + symbol + "</div>",
        iconSize: [30, 30],
        iconAnchor: [15, 15]
      });

      var safeDesc = escapeHtml(issue.description || formatLabel(issue.sub_type));
      var safeReporter = escapeHtml(issue.reported_by || "anonymous");
      var safeSubType = escapeHtml(formatLabel(issue.sub_type));
      var safeSeverity = escapeHtml(issue.severity || "medium");
      var countNum = Number(issue.confirmation_count || 1);

      var imgHtml = issue.image_url
        ? '<img src="' + escapeHtml(issue.image_url) + '" alt="Hazard" class="w-full h-36 object-cover rounded-lg mb-2 border border-slate-700" loading="lazy" />'
        : "";

      var popupHtml =
        '<div class="w-56 text-xs space-y-1.5">' +
        imgHtml +
        '<div class="flex items-center justify-between">' +
        '<span class="font-extrabold uppercase text-amber-400">' + (isPothole ? "Pothole" : "Bin") + " - " + safeSubType + "</span>" +
        '<span class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 font-bold">+' + countNum + "</span></div>" +
        '<p class="text-slate-200">' + safeDesc + "</p>" +
        '<div class="text-[11px] text-slate-400 flex justify-between pt-1 border-t border-slate-800">' +
        '<span>Severity: <strong class="text-white">' + safeSeverity + "</strong></span>" +
        "<span>@" + safeReporter + "</span></div></div>";

      var marker = L.marker([issue.lat, issue.lng], { icon: icon }).bindPopup(popupHtml);
      markersLayer.addLayer(marker);

      var card = document.createElement("div");
      card.className = "p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800/90 border border-slate-800 cursor-pointer transition flex gap-2.5";
      card.addEventListener("click", function () {
        map.flyTo([issue.lat, issue.lng], 18);
        marker.openPopup();
      });

      var thumb = issue.image_url
        ? '<img src="' + escapeHtml(issue.image_url) + '" class="w-16 h-16 rounded-lg object-cover flex-shrink-0 border border-slate-700" loading="lazy" />'
        : "";

      card.innerHTML =
        thumb +
        '<div class="flex-1 min-w-0">' +
        '<div class="flex items-center justify-between gap-1">' +
        '<span class="font-bold text-white truncate">' + (isPothole ? "POTHOLE: " : "BIN: ") + safeSubType.toUpperCase() + "</span>" +
        '<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold text-[10px]">+' + countNum + "</span></div>" +
        '<p class="text-slate-400 truncate mt-0.5">' + safeDesc + "</p>" +
        '<p class="text-[10px] text-slate-500 mt-1">@' + safeReporter + " | " + Number(issue.lat).toFixed(4) + ", " + Number(issue.lng).toFixed(4) + "</p></div>";

      feedEl.appendChild(card);
    });
  }

  function renderLeaderboard() {
    var el = $("leadersContainer");
    if (!allLeaders.length) {
      el.innerHTML = '<p class="text-slate-400 text-center py-8">Create a zero-PII account and report hazards to earn Civic Karma!</p>';
      return;
    }
    el.innerHTML = allLeaders
      .map(function (u, i) {
        return (
          '<div class="flex items-center justify-between p-2.5 rounded-xl bg-slate-900 border border-slate-800">' +
          '<div class="flex items-center gap-2">' +
          '<span class="w-6 h-6 rounded-full bg-slate-800 text-amber-400 font-black flex items-center justify-center">' + (i + 1) + "</span>" +
          '<span class="font-bold text-white">@' + escapeHtml(u.username) + "</span></div>" +
          '<span class="font-extrabold text-amber-400">' + Number(u.karma) + " pts</span></div>"
        );
      })
      .join("");
  }

  function switchSidebarTab(tab) {
    var isFeed = tab === "feed";
    $("feedContainer").classList.toggle("hidden", !isFeed);
    $("leadersContainer").classList.toggle("hidden", isFeed);
    $("tabFeedBtn").className = isFeed ? "flex-1 py-2.5 text-amber-400 border-b-2 border-amber-400" : "flex-1 py-2.5 text-slate-400";
    $("tabLeadersBtn").className = !isFeed ? "flex-1 py-2.5 text-amber-400 border-b-2 border-amber-400" : "flex-1 py-2.5 text-slate-400";
  }

  function syncSubTypeOptions() {
    var cat = $("inputCategory").value;
    var list = SUB_TYPES[cat] || [];
    $("inputSubType").innerHTML = list
      .map(function (opt) {
        return '<option value="' + opt.value + '">' + escapeHtml(opt.label) + "</option>";
      })
      .join("");
  }

  function openReportModal() {
    $("reportErrorBox").classList.add("hidden");
    $("inputLat").value = userCoords.lat;
    $("inputLng").value = userCoords.lng;
    $("reportModal").classList.remove("hidden");
  }

  function closeReportModal() {
    stopReportCamera();
    $("reportModal").classList.add("hidden");
  }

  async function startReportCamera() {
    try {
      reportStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
        audio: false
      });
      $("reportCameraVideo").srcObject = reportStream;
      $("liveCameraBox").classList.remove("hidden");
      $("captureButtonsRow").classList.add("hidden");
    } catch (err) {
      showReportError("Camera unavailable. Please select Photo / Video File upload instead.");
    }
  }

  function stopReportCamera() {
    if (reportStream) {
      reportStream.getTracks().forEach(function (t) { t.stop(); });
      reportStream = null;
    }
    $("liveCameraBox").classList.add("hidden");
    if (!capturedDataUrl) $("captureButtonsRow").classList.remove("hidden");
  }

  function captureLiveFrame() {
    var video = $("reportCameraVideo");
    if (!video.videoWidth) return;
    var dataUrl = compressToJpegDataUrl(video, video.videoWidth, video.videoHeight);
    stopReportCamera();
    finalizeCapturedImage(dataUrl);
  }

  function handleFileUpload(event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;

    if (file.type.indexOf("video/") === 0) {
      var tempVideo = document.createElement("video");
      tempVideo.preload = "metadata";
      tempVideo.muted = true;
      tempVideo.playsInline = true;
      var objUrl = URL.createObjectURL(file);
      tempVideo.src = objUrl;
      tempVideo.onloadeddata = function () {
        tempVideo.currentTime = Math.min(0.3, tempVideo.duration || 0);
      };
      tempVideo.onseeked = function () {
        var dataUrl = compressToJpegDataUrl(tempVideo, tempVideo.videoWidth, tempVideo.videoHeight);
        URL.revokeObjectURL(objUrl);
        finalizeCapturedImage(dataUrl);
      };
      return;
    }

    var reader = new FileReader();
    reader.onload = function (e) {
      var img = new Image();
      img.onload = function () {
        finalizeCapturedImage(compressToJpegDataUrl(img, img.width, img.height));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }

  function finalizeCapturedImage(dataUrl) {
    capturedDataUrl = dataUrl;
    var img = new Image();
    img.onload = function () {
      capturedDHash = compute64BitDHashFromImage(img);
      $("mediaPreviewImg").src = capturedDataUrl;
      $("dhashBadge").textContent = "dHash: " + capturedDHash;
      $("mediaPreviewBox").classList.remove("hidden");
      $("captureButtonsRow").classList.add("hidden");
      $("btnSubmitReport").disabled = false;
      $("btnSubmitReport").textContent = "Submit Verified Hazard Report";
      runMLAnalysis();
    };
    img.src = dataUrl;
  }

  function clearCapturedMedia() {
    capturedDataUrl = null;
    capturedDHash = null;
    detectedMLConfidence = 0;
    $("fileInput").value = "";
    $("mediaPreviewBox").classList.add("hidden");
    $("mlStatusBox").classList.add("hidden");
    $("captureButtonsRow").classList.remove("hidden");
    $("btnSubmitReport").disabled = true;
    $("btnSubmitReport").textContent = "Attach Photo or Video to Enable Submit";
  }

  async function runMLAnalysis() {
    if (!capturedDataUrl) return;
    $("mlStatusBox").classList.remove("hidden");
    $("mlStatusText").textContent = "Analyzing photo with Gemini Vision ML...";

    try {
      var res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageDataUrl: capturedDataUrl })
      });
      var result = await res.json();
      if (!res.ok) throw new Error(result.error || "ML unavailable");

      if (result.category === "pothole" || result.category === "garbage_bin") {
        $("inputCategory").value = result.category;
        syncSubTypeOptions();
        if (result.sub_type) $("inputSubType").value = result.sub_type;
        if (result.severity) $("inputSeverity").value = result.severity;
        if (result.estimated_size_cm) $("inputSizeCm").value = Math.round(result.estimated_size_cm);
        if (result.summary && !$("inputDescription").value) $("inputDescription").value = result.summary;
        detectedMLConfidence = Number(result.confidence || 0.88);
        $("mlStatusText").textContent = "ML Verified: " + formatLabel(result.category) + " (" + Math.round(detectedMLConfidence * 100) + "%)";
      } else {
        $("mlStatusText").textContent = "ML uncertain — check category manually.";
      }
    } catch (err) {
      $("mlStatusText").textContent = "Manual classification active (" + err.message + ")";
    }
  }

  function showReportError(msg) {
    $("reportErrorBox").textContent = msg;
    $("reportErrorBox").classList.remove("hidden");
  }

  async function submitReport(forceMergeIssueId) {
    if (!capturedDataUrl || !capturedDHash) {
      showReportError("A live photo or video frame is strictly required.");
      return;
    }

    var lat = parseFloat($("inputLat").value);
    var lng = parseFloat($("inputLng").value);
    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      showReportError("Valid GPS coordinates are required.");
      return;
    }

    $("btnSubmitReport").disabled = true;
    $("btnSubmitReport").textContent = "Uploading to Cloudflare R2 & D1...";
    $("reportErrorBox").classList.add("hidden");

    var payload = {
      category: $("inputCategory").value,
      sub_type: $("inputSubType").value,
      severity: $("inputSeverity").value,
      lat: lat,
      lng: lng,
      description: $("inputDescription").value.trim(),
      estimated_size_cm: parseInt($("inputSizeCm").value || "0", 10),
      ml_confidence: detectedMLConfidence,
      imageDataUrl: capturedDataUrl,
      dhash: capturedDHash,
      username: currentUser ? currentUser.username : null,
      forceMergeIssueId: forceMergeIssueId || null
    };

    try {
      var res = await fetch("/api/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");

      if (data.requiresConfirmationMerge && data.existingIssue) {
        $("btnSubmitReport").disabled = false;
        $("btnSubmitReport").textContent = "Submit Verified Hazard Report";
        $("mergeDistSpan").textContent = String(data.distanceMeters);
        $("mergeExistingCard").innerHTML =
          '<p class="font-bold text-white uppercase">' + escapeHtml(data.existingIssue.category) + " - " + escapeHtml(formatLabel(data.existingIssue.sub_type)) + "</p>" +
          '<p class="text-slate-400">' + escapeHtml(data.existingIssue.description || "Reported nearby") + "</p>" +
          '<p class="text-amber-400 font-semibold">Confirmations: ' + Number(data.existingIssue.confirmation_count || 1) + "</p>";
        $("btnConfirmMerge").onclick = function () { submitReport(data.existingIssue.id); };
        $("mergeModal").classList.remove("hidden");
        return;
      }

      $("mergeModal").classList.add("hidden");
      clearCapturedMedia();
      $("inputDescription").value = "";
      closeReportModal();

      if (currentUser) {
        currentUser.karma = (currentUser.karma || 0) + 15;
        localStorage.setItem("ddd_user", JSON.stringify(currentUser));
        refreshAuthHeader();
      }
      await fetchIssuesFromServer();
      map.flyTo([lat, lng], 18);
    } catch (err) {
      showReportError(err.message);
      $("btnSubmitReport").disabled = false;
      $("btnSubmitReport").textContent = "Submit Verified Hazard Report";
    }
  }

  function generate12WordSeed() {
    var arr = new Uint32Array(12);
    crypto.getRandomValues(arr);
    var words = [];
    for (var i = 0; i < arr.length; i++) {
      words.push(SEED_WORDLIST[arr[i] % SEED_WORDLIST.length]);
    }
    return words.join(" ");
  }

  function refreshAuthHeader() {
    $("btnAuth").textContent = currentUser ? "@" + currentUser.username + " (" + (currentUser.karma || 0) + " pts)" : "Log In";
  }

  function openAuthModal() {
    $("authErrorBox").classList.add("hidden");
    if (currentUser) {
      $("authLoggedInView").classList.remove("hidden");
      $("authFormsView").classList.add("hidden");
      $("profileUsername").textContent = "@" + currentUser.username;
      $("profileKarma").textContent = (currentUser.karma || 0) + " pts";
    } else {
      $("authLoggedInView").classList.add("hidden");
      $("authFormsView").classList.remove("hidden");
      setAuthMode("login");
    }
    $("authModal").classList.remove("hidden");
  }

  function setAuthMode(mode) {
    authMode = mode;
    ["login", "signup", "recover"].forEach(function (m) {
      $("authTab-" + m).className = m === mode
        ? "auth-tab-btn py-1.5 rounded-lg bg-amber-500 text-slate-950"
        : "auth-tab-btn py-1.5 rounded-lg text-slate-400";
    });
    $("authErrorBox").classList.add("hidden");
    $("authRecoveryInputGroup").classList.toggle("hidden", mode !== "recover");
    $("authPasswordLabel").textContent = mode === "recover" ? "New Password" : "Password";

    if (mode === "signup") {
      pendingSignupPhrase = generate12WordSeed();
      $("seedWordsText").textContent = pendingSignupPhrase;
      $("generatedSeedBox").classList.remove("hidden");
      $("btnAuthSubmit").textContent = "I Saved My Key - Create Account";
    } else {
      $("generatedSeedBox").classList.add("hidden");
      $("btnAuthSubmit").textContent = mode === "login" ? "Log In" : "Reset Password with Seed";
    }
  }

  async function submitAuthForm() {
    var username = $("authUsername").value.trim().toLowerCase();
    var password = $("authPassword").value;
    $("authErrorBox").classList.add("hidden");

    if (username.length < 3 || password.length < 6) {
      $("authErrorBox").textContent = "Username (min 3 chars) and password (min 6 chars) required.";
      $("authErrorBox").classList.remove("hidden");
      return;
    }

    try {
      var passwordHash = await sha256Hex(username + ":" + password);
      var payload = { action: authMode, username: username, passwordHash: passwordHash };

      if (authMode === "signup") {
        var cleanSeed = pendingSignupPhrase.trim().toLowerCase().replace(/\s+/g, " ");
        payload.recoveryHash = await sha256Hex(username + ":" + cleanSeed);
      } else if (authMode === "recover") {
        var inputSeed = $("authRecoveryInput").value.trim().toLowerCase().replace(/\s+/g, " ");
        payload.recoveryHash = await sha256Hex(username + ":" + inputSeed);
        payload.newPasswordHash = passwordHash;
      }

      var res = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || "Authentication failed");

      currentUser = data.user;
      localStorage.setItem("ddd_user", JSON.stringify(currentUser));
      refreshAuthHeader();
      $("authModal").classList.add("hidden");
      fetchIssuesFromServer();
    } catch (err) {
      $("authErrorBox").textContent = err.message;
      $("authErrorBox").classList.remove("hidden");
    }
  }

  async function openARModal() {
    $("arModal").classList.remove("hidden");
    try {
      arStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      $("arVideo").srcObject = arStream;
    } catch (e) {
      $("arFooterHint").textContent = "Camera unavailable — showing 360 street radar.";
    }
    window.addEventListener("deviceorientation", handleOrientation);
    renderARMarkers();
  }

  function closeARModal() {
    if (arStream) {
      arStream.getTracks().forEach(function (t) { t.stop(); });
      arStream = null;
    }
    window.removeEventListener("deviceorientation", handleOrientation);
    $("arModal").classList.add("hidden");
  }

  function handleOrientation(e) {
    var h = typeof e.webkitCompassHeading === "number" ? e.webkitCompassHeading : (typeof e.alpha === "number" ? (360 - e.alpha) % 360 : null);
    if (h !== null) {
      arHeading = Math.round(h);
      $("arManualHeading").value = String(arHeading);
      renderARMarkers();
    }
  }

  function renderARMarkers() {
    $("arHeadingReadout").textContent = "Heading: " + arHeading + " deg | Scanning 250m street radius";
    var layer = $("arMarkersLayer");
    layer.innerHTML = "";
    var FOV = 70;

    allIssues.forEach(function (issue) {
      var dist = haversineMeters(userCoords.lat, userCoords.lng, issue.lat, issue.lng);
      if (dist > 250) return;
      var delta = bearingDegrees(userCoords.lat, userCoords.lng, issue.lat, issue.lng) - arHeading;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;

      if (Math.abs(delta) <= FOV / 2) {
        var xPct = 50 + (delta / (FOV / 2)) * 45;
        var yPct = Math.min(75, Math.max(25, 70 - (dist / 250) * 40));
        var badge = document.createElement("div");
        badge.className = "absolute -translate-x-1/2 -translate-y-1/2 px-3 py-1.5 rounded-xl bg-slate-950/90 border border-amber-400 text-xs shadow-xl";
        badge.style.left = xPct + "%";
        badge.style.top = yPct + "%";
        badge.innerHTML =
          '<div class="font-extrabold text-amber-400 whitespace-nowrap">' + (issue.category === "pothole" ? "POTHOLE" : "BIN") + " - " + Math.round(dist) + "m</div>" +
          '<div class="text-[10px] text-slate-200 whitespace-nowrap">' + escapeHtml(formatLabel(issue.sub_type)) + " (+" + Number(issue.confirmation_count || 1) + ")</div>";
        layer.appendChild(badge);
      }
    });
  }

  function toggleARRuler() {
    arRulerActive = !arRulerActive;
    arTapPoints = [];
    var canvas = $("arMeasureCanvas");
    $("arRulerGrid").classList.toggle("hidden", !arRulerActive);
    canvas.classList.toggle("hidden", !arRulerActive);
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    $("arFooterHint").textContent = arRulerActive
      ? "Hold phone ~1m above pothole and tap LEFT edge then RIGHT edge."
      : "Point camera down the street to spot reported potholes & bins.";
  }

  function handleARMeasureTap(e) {
    if (!arRulerActive) return;
    var canvas = $("arMeasureCanvas");
    var ctx = canvas.getContext("2d");
    var rect = canvas.getBoundingClientRect();
    var pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };

    if (arTapPoints.length >= 2) {
      arTapPoints = [];
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    arTapPoints.push(pt);
    ctx.fillStyle = "#f59e0b";
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 6, 0, Math.PI * 2);
    ctx.fill();

    if (arTapPoints.length === 2) {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(arTapPoints[0].x, arTapPoints[0].y);
      ctx.lineTo(arTapPoints[1].x, arTapPoints[1].y);
      ctx.stroke();
      var pxDist = Math.hypot(arTapPoints[1].x - arTapPoints[0].x, arTapPoints[1].y - arTapPoints[0].y);
      var estCm = Math.max(5, Math.round((pxDist / canvas.width) * 115));
      $("inputSizeCm").value = String(estCm);
      $("arFooterHint").textContent = "Estimated Width: ~" + estCm + " cm (saved to Report form)";
    }
  }

  function bindEvents() {
    $("btnThemeToggle").addEventListener("click", toggleMapTheme);
    $("btnOpenAR").addEventListener("click", openARModal);
    $("btnToggleSidebar").addEventListener("click", function () {
      var sb = $("sidebar");
      sb.classList.toggle("hidden");
      sb.classList.toggle("fixed");
      sb.classList.toggle("inset-y-12");
      sb.classList.toggle("right-0");
    });
    $("btnAuth").addEventListener("click", openAuthModal);
    $("btnMyGPS").addEventListener("click", function () { locateUser(true); });
    $("btnOpenReportTop").addEventListener("click", openReportModal);
    $("btnOpenReportFab").addEventListener("click", openReportModal);

    document.querySelectorAll(".filter-chip").forEach(function (btn) {
      btn.addEventListener("click", function () { setFilter(btn.getAttribute("data-filter")); });
    });

    $("tabFeedBtn").addEventListener("click", function () { switchSidebarTab("feed"); });
    $("tabLeadersBtn").addEventListener("click", function () { switchSidebarTab("leaders"); });

    $("btnCloseReport").addEventListener("click", closeReportModal);
    $("btnStartCamera").addEventListener("click", startReportCamera);
    $("btnSnapFrame").addEventListener("click", captureLiveFrame);
    $("btnCancelCamera").addEventListener("click", stopReportCamera);
    $("btnClearMedia").addEventListener("click", clearCapturedMedia);
    $("fileInput").addEventListener("change", handleFileUpload);
    $("btnRescanML").addEventListener("click", runMLAnalysis);
    $("btnRefreshReportGPS").addEventListener("click", function () { locateUser(true); });
    $("inputCategory").addEventListener("change", syncSubTypeOptions);
    $("btnSubmitReport").addEventListener("click", function () { submitReport(null); });

    $("btnCloseMerge").addEventListener("click", function () { $("mergeModal").classList.add("hidden"); });

    $("btnCloseAuth").addEventListener("click", function () { $("authModal").classList.add("hidden"); });
    $("btnLogout").addEventListener("click", function () {
      currentUser = null;
      localStorage.removeItem("ddd_user");
      refreshAuthHeader();
      $("authModal").classList.add("hidden");
    });
    document.querySelectorAll(".auth-tab-btn").forEach(function (btn) {
      btn.addEventListener("click", function () { setAuthMode(btn.getAttribute("data-authmode")); });
    });
    $("btnCopySeed").addEventListener("click", function () {
      if (navigator.clipboard) navigator.clipboard.writeText(pendingSignupPhrase);
    });
    $("btnDownloadSeed").addEventListener("click", function () {
      var u = $("authUsername").value.trim() || "civic_user";
      var blob = new Blob(["dupkadodupka.party Recovery Key\nUsername: " + u + "\nSeed: " + pendingSignupPhrase + "\n"], { type: "text/plain" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "dupkadodupka-recovery-" + u + ".txt";
      a.click();
    });
    $("btnAuthSubmit").addEventListener("click", submitAuthForm);

    $("btnCloseAR").addEventListener("click", closeARModal);
    $("btnARRuler").addEventListener("click", toggleARRuler);
    $("arMeasureCanvas").addEventListener("click", handleARMeasureTap);
    $("arManualHeading").addEventListener("input", function (e) {
      arHeading = Number(e.target.value);
      renderARMarkers();
    });
    $("btnIOSCompass").addEventListener("click", async function () {
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        try {
          if ((await DeviceOrientationEvent.requestPermission()) === "granted") $("btnIOSCompass").classList.add("hidden");
        } catch (e) {}
      } else {
        $("btnIOSCompass").classList.add("hidden");
      }
    });
  }

  function init() {
    bindEvents();
    map = L.map("map", { zoomControl: false }).setView(DEFAULT_CENTER, 14);
    L.control.zoom({ position: "bottomleft" }).addTo(map);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap"
    }).addTo(map);
    markersLayer = L.layerGroup().addTo(map);

    map.on("click", function (e) {
      userCoords = { lat: Number(e.latlng.lat.toFixed(6)), lng: Number(e.latlng.lng.toFixed(6)) };
      if (draftPinMarker) map.removeLayer(draftPinMarker);
      draftPinMarker = L.circleMarker(e.latlng, { radius: 7, color: "#f59e0b", fillColor: "#f59e0b", fillOpacity: 0.85 }).addTo(map);
      $("inputLat").value = userCoords.lat;
      $("inputLng").value = userCoords.lng;
    });

    syncSubTypeOptions();
    refreshAuthHeader();
    locateUser(false);
    fetchIssuesFromServer();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();