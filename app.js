/**
 * NYPL Holdings Library Finder
 * Vanilla JavaScript Module
 * Leaflet Map & Walking Route Integration
 */

(function () {
  'use strict';

  // Constants
  const DEFAULT_NYC_CENTER = [40.7128, -74.0060];
  const DEFAULT_ZOOM = 11;
  const NYPL_BASE_URL = 'https://www.nypl.org';

  // Known branch aliases for enhanced matching
  const BRANCH_ALIASES = {
    'snfl': ['snfl', 'stavros niarchos', 'stavros niarchos foundation library', 'mid manhattan'],
    'schwarzman': ['schwarzman', 'stephen a schwarzman', 'main library', '42nd st library', '42nd street library'],
    'lpa': ['lpa', 'performing arts', 'library for the performing arts', 'lincoln center'],
    'schomburg': ['schomburg', 'schomburg center'],
    'heiskell': ['heiskell', 'andrew heiskell'],
    '115th-street': ['115th street', 'harry belafonte', 'harry belafonte 115th street'],
  };

  // State Management
  const state = {
    libraries: [],
    map: null,
    markersMap: new Map(), // libId -> { library, marker, isMatched }
    matchedLibraries: [],
    userLocation: null, // { lat, lng } if permission granted
    userMarker: null,
    routeLayersGroup: null, // FeatureGroup for route polyline layers
    calculatedRoutes: new Map(), // libId -> { duration, distance, direct_miles, geojson, rank }
    mostWalkableLibId: null,
    activeRouteLibId: null,
    routingAbortController: null
  };

  // DOM Elements
  const DOM = {
    holdingsInput: document.getElementById('holdings-input'),
    findBtn: document.getElementById('find-btn'),
    sampleBtn: document.getElementById('sample-btn'),
    resetBtn: document.getElementById('reset-btn'),
    locateBtn: document.getElementById('locate-btn'),
    resultsPanel: document.getElementById('results-panel'),
    statusBadge: document.getElementById('status-badge'),
    matchedTags: document.getElementById('matched-tags'),
    warningMessage: document.getElementById('warning-message'),
    warningText: document.getElementById('warning-text'),
    legendRoute: document.getElementById('legend-route'),
    mapContainer: document.getElementById('map')
  };

  /**
   * Helper: Normalize string for fuzzy matching
   */
  function normalizeText(str) {
    if (!str) return '';
    return str
      .toString()
      .toLowerCase()
      .replace(/[\u00a0\xa0]/g, ' ') // Non-breaking space
      .replace(/[\u200b-\u200d\ufeff]/g, '') // Zero-width spaces
      .replace(/[^\w\s]/g, ' ') // Remove special characters & punctuation
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Helper: Strip common library noise words
   */
  function stripNoiseWords(str) {
    return str
      .replace(/\b(library|branch|center|division|building|collection|reading room)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Helper: Safely escape HTML to prevent XSS
   */
  function escapeHtml(str) {
    if (!str) return '';
    return str
      .toString()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Helper: Haversine straight-line distance in miles
   */
  function calculateHaversineMiles(lat1, lon1, lat2, lon2) {
    const R = 3958.8; // Radius of Earth in miles
    const toRad = deg => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * Helper: Round number to fixed decimals
   */
  function roundNumber(num, decimals = 2) {
    if (typeof num !== 'number' || isNaN(num)) return 0;
    const factor = Math.pow(10, decimals);
    return Math.round(num * factor) / factor;
  }

  /**
   * Helper: Format duration (seconds) to readable string
   */
  function formatDuration(seconds) {
    if (typeof seconds !== 'number' || isNaN(seconds) || seconds <= 0) return '';
    const mins = Math.round(seconds / 60);
    if (mins < 1) return '< 1 min';
    if (mins >= 60) {
      const hours = Math.floor(mins / 60);
      const remMins = mins % 60;
      return remMins > 0 ? `${hours} hr ${remMins} min` : `${hours} hr`;
    }
    return `${mins} min`;
  }

  /**
   * Helper: Format distance (meters) to miles
   */
  function formatDistance(meters) {
    if (typeof meters !== 'number' || isNaN(meters) || meters <= 0) return '';
    const miles = (meters * 0.000621371).toFixed(1);
    return `${miles} mi`;
  }

  /**
   * Create SVG Map Pin Icon
   * @param {boolean} isMatched
   * @param {boolean} isClosest
   */
  function createPinIcon(isMatched = false, isClosest = false) {
    let colorClass = 'pin-red';
    let extraHtml = '';

    if (isClosest) {
      colorClass = 'pin-closest';
      extraHtml = `
        <div class="closest-badge-pill">★ Closest</div>
        <div class="pulse-ring" style="width: 38px; height: 38px; background: rgba(16, 185, 129, 0.55);"></div>
      `;
    } else if (isMatched) {
      colorClass = 'pin-green';
      extraHtml = '<div class="pulse-ring"></div>';
    }

    const svgPath = 'M12 0C7.58 0 4 3.58 4 8c0 5.25 7 13 8 16 1-3 8-10.75 8-16 0-4.42-3.58-8-8-8zm0 11c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3z';

    const htmlContent = `
      <div class="custom-pin ${colorClass}">
        ${extraHtml}
        <svg class="pin-svg" viewBox="0 0 24 24" width="28" height="36" fill="currentColor">
          <path d="${svgPath}"/>
        </svg>
      </div>
    `;

    return L.divIcon({
      className: 'custom-leaflet-marker',
      html: htmlContent,
      iconSize: [28, 36],
      iconAnchor: [14, 36],
      popupAnchor: [0, -36]
    });
  }

  /**
   * Format NYPL URL
   */
  function buildFullUrl(path) {
    if (!path) return NYPL_BASE_URL;
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path;
    }
    return `${NYPL_BASE_URL}${path.startsWith('/') ? '' : '/'}${path}`;
  }

  /**
   * Fetch and preprocess data.json
   */
  async function loadLibraryData() {
    try {
      const response = await fetch('data.json');
      if (!response.ok) {
        throw new Error(`Failed to load data.json: HTTP ${response.status}`);
      }
      const rawData = await response.json();
      
      state.libraries = parseDataJson(rawData);
      console.log(`Loaded ${state.libraries.length} libraries from data.json.`);
    } catch (err) {
      console.error('Error loading library data:', err);
    }
  }

  /**
   * Parse column-oriented or standard array data.json
   */
  function parseDataJson(rawData) {
    const libraries = [];

    // Case 1: Pandas / column-oriented JSON format {"id": {"0": "..."}, "name": {"0": "..."}, ...}
    if (rawData && rawData.id && typeof rawData.id === 'object' && !Array.isArray(rawData)) {
      const keys = Object.keys(rawData.id);
      for (const idx of keys) {
        const id = rawData.id[idx] || '';
        const name = (rawData.name && rawData.name[idx]) ? rawData.name[idx] : id.replace(/-/g, ' ');
        const url = rawData.url ? rawData.url[idx] : '';
        const address_line1 = rawData.address_line1 ? rawData.address_line1[idx] : '';
        const locality = rawData.locality ? rawData.locality[idx] : '';
        const postal_code = rawData.postal_code ? rawData.postal_code[idx] : '';
        const lat = parseFloat(rawData.lat ? rawData.lat[idx] : 0);
        const lng = parseFloat(rawData.lng ? rawData.lng[idx] : 0);

        if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
          libraries.push(buildLibraryObject(id, name, url, address_line1, locality, postal_code, lat, lng));
        }
      }
    } 
    // Case 2: Array of objects [{ id, name, url, ... }]
    else if (Array.isArray(rawData)) {
      for (const item of rawData) {
        const id = item.id || '';
        const name = item.name || id.replace(/-/g, ' ');
        const url = item.url || '';
        const address_line1 = item.address_line1 || '';
        const locality = item.locality || '';
        const postal_code = item.postal_code || '';
        const lat = parseFloat(item.lat);
        const lng = parseFloat(item.lng);

        if (!isNaN(lat) && !isNaN(lng)) {
          libraries.push(buildLibraryObject(id, name, url, address_line1, locality, postal_code, lat, lng));
        }
      }
    }

    return libraries;
  }

  /**
   * Construct library record with normalized search keys
   */
  function buildLibraryObject(id, name, url, address_line1, locality, postal_code, lat, lng) {
    const nameNorm = normalizeText(name);
    const idNorm = normalizeText(id.replace(/-/g, ' '));
    const nameStripped = stripNoiseWords(nameNorm);

    return {
      id,
      name,
      url,
      fullUrl: buildFullUrl(url),
      address_line1,
      locality,
      postal_code,
      lat,
      lng,
      nameNorm,
      idNorm,
      nameStripped
    };
  }

  /**
   * Initialize Leaflet Map
   */
  function initMap() {
    if (state.map) return;

    state.map = L.map(DOM.mapContainer || 'map', {
      center: DEFAULT_NYC_CENTER,
      zoom: DEFAULT_ZOOM,
      zoomControl: true
    });

    // OpenStreetMap Tile Layer
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(state.map);

    // Layer group for walking route polylines
    state.routeLayersGroup = L.featureGroup().addTo(state.map);

    // Invalidate size after layout settles to guarantee complete rendering
    setTimeout(() => {
      if (state.map) state.map.invalidateSize();
    }, 150);
  }

  /**
   * Plot initial Red markers for all libraries
   */
  function plotInitialMarkers() {
    state.markersMap.clear();

    state.libraries.forEach(lib => {
      const marker = L.marker([lib.lat, lib.lng], {
        icon: createPinIcon(false, false),
        title: lib.name
      });

      marker.bindPopup(buildPopupHtml(lib, false));
      marker.addTo(state.map);

      state.markersMap.set(lib.id, {
        library: lib,
        marker: marker,
        isMatched: false
      });
    });
  }

  /**
   * Build Google Maps directions URL (walking or bicycling)
   */
  function buildDirectionsUrl(destLat, destLng, mode = 'walking') {
    const baseUrl = 'https://www.google.com/maps/dir/?api=1';
    const destParam = `destination=${destLat},${destLng}`;
    const modeParam = `travelmode=${mode}`;

    if (state.userLocation && typeof state.userLocation.lat === 'number' && typeof state.userLocation.lng === 'number') {
      const originParam = `origin=${state.userLocation.lat},${state.userLocation.lng}`;
      return `${baseUrl}&${originParam}&${destParam}&${modeParam}`;
    }

    return `${baseUrl}&${destParam}&${modeParam}`;
  }

  /**
   * Generate Leaflet Popup Content HTML
   */
  function buildPopupHtml(lib, isMatched) {
    const isClosest = isMatched && (state.mostWalkableLibId === lib.id);
    let badgeClass = isMatched ? 'badge-matched' : 'badge-unmatched';
    const sysLookup = {
      'Brooklyn': 'BPL',
      'Queens': 'QPL'
    };
    const libSys = sysLookup[lib.locality] || 'NYPL';
    let badgeText = isMatched ? 'Matched Branch' : `${libSys} Location`;
    if (isClosest) {
      badgeText = '★ Closest Matched Branch';
    }

    const walkingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'walking');
    const bikingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'bicycling');

    let routeBadgeHtml = '';
    const routeInfo = state.calculatedRoutes.get(lib.id);
    if (routeInfo && isMatched) {
      if (routeInfo.duration) {
        const timeStr = formatDuration(routeInfo.duration);
        const distStr = formatDistance(routeInfo.distance);
        routeBadgeHtml = `
          <div class="popup-route-badge ${isClosest ? 'closest' : ''}">
            🚶 ${isClosest ? '★ ' : ''}${timeStr} walk ${distStr ? `(${distStr})` : ''}
          </div>
        `;
      } else if (routeInfo.direct_miles) {
        routeBadgeHtml = `
          <div class="popup-route-badge ${isClosest ? 'closest' : ''}">
            ~${routeInfo.direct_miles} mi direct distance
          </div>
        `;
      }
    }

    return `
      <div class="popup-card">
        <span class="popup-badge ${badgeClass}">${badgeText}</span>
        <h3 class="popup-title">${escapeHtml(lib.name)}</h3>
        <div class="popup-info">
          <div class="popup-address">${escapeHtml(lib.address_line1)}</div>
          <div>${escapeHtml(lib.locality)}, NY <span class="popup-postal">${escapeHtml(lib.postal_code)}</span></div>
          ${routeBadgeHtml}
        </div>
        <div class="popup-actions">
          <a href="${escapeHtml(lib.fullUrl)}" target="_blank" rel="noopener noreferrer" class="popup-link">
            Visit ${libSys} Page &rarr;
          </a>
          <a href="${escapeHtml(walkingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="popup-directions-link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="13.5" cy="4" r="1.5"></circle>
              <path d="M13 8.5L9.5 12l2.5 4.5-2.5 5.5"></path>
              <path d="M8 12.5l-3.5 2.5"></path>
              <path d="M14.5 10l3.5 3.5-2 4.5"></path>
            </svg>
            Walking Directions &rarr;
          </a>
          <a href="${escapeHtml(bikingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="popup-directions-link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="5.5" cy="17.5" r="3.5"></circle>
              <circle cx="18.5" cy="17.5" r="3.5"></circle>
              <path d="M15 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"></path>
              <path d="M12 17.5V14l-3-3 4-3 2 3h3"></path>
            </svg>
            Biking Directions &rarr;
          </a>
        </div>
      </div>
    `;
  }

  /**
   * Request Geolocation permission & get user position
   */
  function requestUserLocation(panToUser = false) {
    if (!('geolocation' in navigator)) {
      console.log('Geolocation is not supported by this browser.');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const lat = position.coords.latitude;
        const lng = position.coords.longitude;
        state.userLocation = { lat, lng };

        updateUserLocationMarker(lat, lng);
        updateAllMarkerPopups();

        if (panToUser && state.map) {
          state.map.setView([lat, lng], 14, { animate: true });
        }

        // If matched libraries are already displayed, calculate walking routes
        if (state.matchedLibraries.length > 0 && state.calculatedRoutes.size === 0) {
          calculateWalkingRoutes(state.matchedLibraries);
        }
      },
      (error) => {
        console.warn('Geolocation access denied or failed:', error.message);
        if (panToUser) {
          alert('Could not access location. Please ensure location permissions are enabled in your browser.');
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000
      }
    );
  }

  /**
   * Render or update user location marker dot on map
   */
  function updateUserLocationMarker(lat, lng) {
    if (!state.map) return;

    if (state.userMarker) {
      state.userMarker.setLatLng([lat, lng]);
    } else {
      const userIcon = L.divIcon({
        className: 'user-location-custom-marker',
        html: `
          <div class="user-location-pin">
            <div class="user-location-pulse"></div>
            <div class="user-location-dot"></div>
          </div>
        `,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
        popupAnchor: [0, -12]
      });

      state.userMarker = L.marker([lat, lng], {
        icon: userIcon,
        title: 'Your Location',
        zIndexOffset: 2000
      }).addTo(state.map);

      state.userMarker.bindPopup(`
        <div class="popup-card">
          <span class="popup-badge badge-matched" style="background: rgba(59,130,246,0.2); color: #60a5fa; border-color: rgba(59,130,246,0.4);">Your Location</span>
          <h3 class="popup-title">Current Location</h3>
          <div class="popup-info">Latitude: ${lat.toFixed(4)}, Longitude: ${lng.toFixed(4)}</div>
        </div>
      `);
    }
  }

  /**
   * Update popups of all library markers on map
   */
  function updateAllMarkerPopups() {
    state.markersMap.forEach(({ library, marker, isMatched }) => {
      marker.setPopupContent(buildPopupHtml(library, isMatched));
    });
  }

  /**
   * Parse raw text for library names (ai_instructions3.txt)
   */
  function parseHoldingsText(rawText) {
    if (!rawText || !rawText.trim()) return [];

    const lines = rawText.split(/\r?\n/);
    const candidates = [];

    for (const rawLine of lines) {
      const cleanLine = rawLine
        .replace(/[\u00a0\xa0]/g, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .trim();

      if (!cleanLine) continue;
      if (cleanLine.includes('|')) continue;
      if (/home library/i.test(cleanLine)) continue;

      candidates.push(cleanLine);
    }

    return [...new Set(candidates)];
  }

  /**
   * Fuzzy / Normalized matching logic
   */
  function findMatchingLibraries(candidates) {
    const matchedSet = new Set();

    candidates.forEach(query => {
      const matchedLib = matchSingleCandidate(query);
      if (matchedLib) {
        matchedSet.add(matchedLib);
      }
    });

    return Array.from(matchedSet);
  }

  /**
   * Match a single candidate string against library records
   */
  function matchSingleCandidate(query) {
    const qNorm = normalizeText(query);
    if (!qNorm) return null;

    const qStripped = stripNoiseWords(qNorm);

    // 1. Check known alias map first
    for (const lib of state.libraries) {
      const aliases = BRANCH_ALIASES[lib.id];
      if (aliases) {
        for (const alias of aliases) {
          const aliasNorm = normalizeText(alias);
          if (qNorm === aliasNorm || qStripped === aliasNorm || qNorm.includes(aliasNorm)) {
            return lib;
          }
        }
      }
    }

    // 2. Exact match against name or id
    for (const lib of state.libraries) {
      if (qNorm === lib.nameNorm || qNorm === lib.idNorm) {
        return lib;
      }
    }

    // 3. Match stripped names
    if (qStripped.length >= 3) {
      for (const lib of state.libraries) {
        if (qStripped === lib.nameStripped || qStripped === lib.idNorm) {
          return lib;
        }
      }
    }

    // 4. Check abbreviation conversion
    const qStConv = qNorm.replace(/\bst\b/g, 'street');
    for (const lib of state.libraries) {
      const libStConv = lib.nameNorm.replace(/\bst\b/g, 'street');
      if (qStConv === libStConv || qStConv === stripNoiseWords(libStConv)) {
        return lib;
      }
    }

    // 5. Substring matching
    let bestMatch = null;
    let maxScore = 0;

    for (const lib of state.libraries) {
      const libStripped = lib.nameStripped;
      
      if (libStripped && (qStripped.includes(libStripped) || libStripped.includes(qStripped))) {
        const score = Math.min(qStripped.length, libStripped.length);
        if (score > maxScore && score >= 3) {
          maxScore = score;
          bestMatch = lib;
        }
      }
    }

    return bestMatch;
  }

  /**
   * Update Leaflet Markers & Map Framing
   */
  function updateMapMarkers(matchedLibraries, closestLibId = null) {
    const matchedIds = new Set(matchedLibraries.map(l => l.id));
    const matchedBounds = [];

    state.markersMap.forEach(({ library, marker }, libId) => {
      const isMatched = matchedIds.has(libId);
      const isClosest = isMatched && (libId === closestLibId);

      marker.setIcon(createPinIcon(isMatched, isClosest));
      marker.setPopupContent(buildPopupHtml(library, isMatched));

      if (isMatched) {
        marker.setZIndexOffset(isClosest ? 1500 : 1000);
        matchedBounds.push([library.lat, library.lng]);
      } else {
        marker.setZIndexOffset(0);
      }
    });

    // Fit map bounds to frame matched green markers (and user location if available)
    if (matchedBounds.length > 0) {
      const allBounds = [...matchedBounds];
      if (state.userLocation && state.userLocation.lat && state.userLocation.lng) {
        allBounds.push([state.userLocation.lat, state.userLocation.lng]);
      }

      if (allBounds.length === 1) {
        state.map.setView(allBounds[0], 14, { animate: true });
      } else {
        const bounds = L.latLngBounds(allBounds);
        state.map.fitBounds(bounds, {
          padding: [50, 50],
          maxZoom: 15,
          animate: true
        });
      }
    }
  }

  /**
   * Calculate Walking Routes for Matched Libraries
   */
  async function calculateWalkingRoutes(matchedLibraries) {
    if (!state.userLocation || !matchedLibraries || matchedLibraries.length === 0) {
      return;
    }

    if (state.routingAbortController) {
      state.routingAbortController.abort();
    }
    state.routingAbortController = new AbortController();
    const signal = state.routingAbortController.signal;

    const uLat = state.userLocation.lat;
    const uLng = state.userLocation.lng;

    // 1. Compute straight-line distances first for instantaneous feedback
    const ranked = matchedLibraries.map(lib => {
      const directMiles = calculateHaversineMiles(uLat, uLng, lib.lat, lib.lng);
      return {
        lib,
        directMiles,
        duration: directMiles * 20 * 60, // estimated 20 min/mile
        distance: directMiles * 1609.34,
        geojson: null
      };
    }).sort((a, b) => a.directMiles - b.directMiles);

    let tentativeClosestId = ranked[0].lib.id;
    state.mostWalkableLibId = tentativeClosestId;
    ranked.forEach((item, idx) => {
      state.calculatedRoutes.set(item.lib.id, {
        duration: item.duration,
        distance: item.distance,
        direct_miles: roundNumber(item.directMiles, 2),
        geojson: null,
        rank: idx + 1
      });
    });

    // Update tags & markers with initial straight-line ranking
    updateResultsUIWithRoutes();
    updateMapMarkers(matchedLibraries, state.mostWalkableLibId);

    // 2. Attempt detailed walking routes
    // Strategy A: Try route.php proxy (when run with PHP)
    let fetchedViaPhp = false;
    try {
      const payload = {
        user_location: { lat: uLat, lng: uLng },
        libraries: matchedLibraries.map(l => ({
          id: l.id,
          name: l.name,
          address_line1: l.address_line1,
          locality: l.locality,
          postal_code: l.postal_code,
          fullUrl: l.fullUrl,
          lat: l.lat,
          lng: l.lng
        }))
      };

      const res = await fetch('route.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
      });

      if (res.ok) {
        const data = await res.json();
        if (data && data.success && Array.isArray(data.top_libraries) && data.top_libraries.length > 0) {
          fetchedViaPhp = true;
          data.top_libraries.forEach(item => {
            if (item.library && item.library.id) {
              state.calculatedRoutes.set(item.library.id, {
                duration: item.duration,
                distance: item.distance,
                direct_miles: item.direct_miles,
                geojson: item.geojson,
                rank: item.rank
              });
            }
          });
          if (Array.isArray(data.other_libraries)) {
            data.other_libraries.forEach(item => {
              if (item.library && item.library.id) {
                state.calculatedRoutes.set(item.library.id, {
                  duration: item.duration,
                  distance: item.distance,
                  direct_miles: item.direct_miles,
                  geojson: item.geojson,
                  rank: item.rank
                });
              }
            });
          }
          state.mostWalkableLibId = data.top_libraries[0].library.id;
        }
      }
    } catch (e) {
      // route.php not available (e.g. running Python http.server or static hosting)
    }

    // Strategy B: If route.php didn't provide detailed routes, use OSRM public walking API
    if (!fetchedViaPhp && !signal.aborted) {
      const topCandidates = ranked.slice(0, 5);
      await Promise.all(
        topCandidates.map(async (item) => {
          if (signal.aborted) return;
          try {
            const osrmUrl = `https://router.project-osrm.org/route/v1/foot/${uLng},${uLat};${item.lib.lng},${item.lib.lat}?overview=full&geometries=geojson`;
            const osrmRes = await fetch(osrmUrl, { signal });
            if (osrmRes.ok) {
              const osrmData = await osrmRes.json();
              if (osrmData.code === 'Ok' && osrmData.routes && osrmData.routes[0]) {
                const r = osrmData.routes[0];
                state.calculatedRoutes.set(item.lib.id, {
                  duration: r.duration,
                  distance: r.distance,
                  direct_miles: roundNumber(item.directMiles, 2),
                  geojson: r.geometry,
                  rank: 1
                });
              }
            }
          } catch (err) {
            // Keep estimated distance
          }
        })
      );

      // Identify most walkable branch by shortest walking duration
      let bestLibId = tentativeClosestId;
      let minDuration = Infinity;

      matchedLibraries.forEach(lib => {
        const info = state.calculatedRoutes.get(lib.id);
        if (info && typeof info.duration === 'number' && info.duration < minDuration) {
          minDuration = info.duration;
          bestLibId = lib.id;
        }
      });

      state.mostWalkableLibId = bestLibId;
    }

    if (signal.aborted) return;

    // Draw route on map
    drawWalkingRoute(state.mostWalkableLibId);

    // Update UI elements
    updateResultsUIWithRoutes();
    updateMapMarkers(matchedLibraries, state.mostWalkableLibId);

    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'inline-flex';
    }
  }

  /**
   * Draw Walking Route Polyline on Leaflet Map
   */
  function drawWalkingRoute() {
    if (!state.map || !state.userLocation) return;
    if (!state.routeLayersGroup) {
      state.routeLayersGroup = L.featureGroup().addTo(state.map);
    }
    state.routeLayersGroup.clearLayers();
    
    // Define distinct color palette by rank
    const rankColors = {
      1: '#10b981', // Emerald Green (Closest / #1)
      2: '#3b82f6', // Vibrant Blue (#2)
      3: '#8b5cf6'  // Purple (#3)
    };
    const defaultColor = '#64748b'; // Slate gray for any remaining libraries

    // Iterate over all calculated routes and draw each
    state.calculatedRoutes.forEach((routeInfo, libId) => {
      const targetLib = state.libraries.find(l => l.id === libId);
      if (!targetLib) return;
      const uLat = state.userLocation.lat;
      const uLng = state.userLocation.lng;
      const rank = routeInfo.rank || 4;
      console.log("rank",rank)
      const routeColor = rankColors[rank] || defaultColor;

      if (routeInfo && routeInfo.geojson) {
        const routeLayer = L.geoJSON(routeInfo.geojson, {
          style: {
            color: routeColor,
            weight: 5,
            opacity: 0.9,
            lineCap: 'round',
            lineJoin: 'round'
          }
        });
        const timeStr = formatDuration(routeInfo.duration);
        if (timeStr) {
          routeLayer.bindTooltip(`🚶 ${escapeHtml(targetLib.name)}: ${timeStr} walk`, { sticky: true });
        }
        routeLayer.addTo(state.routeLayersGroup);
      } else {
        const line = L.polyline([[uLat, uLng], [targetLib.lat, targetLib.lng]], {
          color: '#10b981',
          weight: 4,
          dashArray: '6, 8',
          opacity: 0.85
        });
        line.bindTooltip(`🚶 ${escapeHtml(targetLib.name)}`, { sticky: true });
        line.addTo(state.routeLayersGroup);
      }
    });

    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'inline-flex';
    }
  }

  /**
   * Update Status / Results Panel UI
   */
  function updateResultsUI(candidates, matchedLibraries) {
    DOM.resultsPanel.classList.remove('hidden');

    const matchCount = matchedLibraries.length;

    if (matchCount > 0) {
      // Success State
      DOM.statusBadge.className = 'status-count-badge success';
      DOM.statusBadge.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        Found ${matchCount} matching branch${matchCount === 1 ? '' : 'es'}
      `;

      updateResultsUIWithRoutes();
      DOM.warningMessage.classList.add('hidden');
    } else {
      // 0 Matches state
      DOM.statusBadge.className = 'status-count-badge warning';
      DOM.statusBadge.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        0 matching branches found
      `;

      DOM.matchedTags.innerHTML = '';
      DOM.warningMessage.classList.remove('hidden');

      if (candidates.length > 0) {
        DOM.warningText.innerHTML = `
          Parsed ${candidates.length} potential branch name${candidates.length === 1 ? '' : 's'} (${candidates.map(c => `"${escapeHtml(c)}"`).join(', ')}), but no matching branches were found in <code>data.json</code>.
        `;
      } else {
        DOM.warningText.innerHTML = `
          No potential branch names found in the pasted text.
        `;
      }
    }
  }

  /**
   * Update Results Tags & Summary with Walk Information
   */
  function updateResultsUIWithRoutes() {
    if (!DOM.matchedTags || state.matchedLibraries.length === 0) return;

    // Render Tags with subtle walk indicators
    DOM.matchedTags.innerHTML = state.matchedLibraries
      .map(lib => {
        const isClosest = state.mostWalkableLibId === lib.id;
        const route = state.calculatedRoutes.get(lib.id);
        let badgeHtml = '';

        if (route) {
          if (isClosest) {
            const timeStr = formatDuration(route.duration);
            badgeHtml = `<span class="tag-walk-badge">★ Closest${timeStr ? ` &bull; ${timeStr}` : ''}</span>`;
          } else if (route.duration) {
            const timeStr = formatDuration(route.duration);
            badgeHtml = `<span class="tag-walk-badge">${timeStr}</span>`;
          }
        }

        return `
          <button class="branch-tag ${isClosest ? 'most-walkable' : ''}" data-lib-id="${escapeHtml(lib.id)}" type="button">
            <span class="tag-dot"></span>
            <span>${escapeHtml(lib.name)}</span>
            ${badgeHtml}
          </button>
        `;
      })
      .join('');

    // Attach click listeners to tags
    DOM.matchedTags.querySelectorAll('.branch-tag').forEach(tagBtn => {
      tagBtn.addEventListener('click', () => {
        const libId = tagBtn.getAttribute('data-lib-id');
        const record = state.markersMap.get(libId);
        if (record) {
          drawWalkingRoute(libId);
          state.map.setView([record.library.lat, record.library.lng], 15, { animate: true });
          record.marker.openPopup();
        }
      });
    });

    // Subtly append closest branch summary to status badge if available
    if (state.mostWalkableLibId) {
      const closestLib = state.libraries.find(l => l.id === state.mostWalkableLibId);
      const route = state.calculatedRoutes.get(state.mostWalkableLibId);
      if (closestLib && route) {
        const timeStr = formatDuration(route.duration);
        const existingNote = DOM.statusBadge.querySelector('.status-walkable-note');
        if (existingNote) {
          existingNote.remove();
        }
        const noteEl = document.createElement('span');
        noteEl.className = 'status-walkable-note';
        noteEl.innerHTML = `Closest: <strong>${escapeHtml(closestLib.name)}</strong>${timeStr ? ` (~${timeStr} walk)` : ''}`;
        DOM.statusBadge.appendChild(noteEl);
      }
    }
  }

  /**
   * Reset Functionality
   */
  function handleReset() {
    DOM.holdingsInput.value = '';
    DOM.resultsPanel.classList.add('hidden');
    DOM.matchedTags.innerHTML = '';
    DOM.warningMessage.classList.add('hidden');

    state.matchedLibraries = [];
    state.calculatedRoutes.clear();
    state.mostWalkableLibId = null;
    state.activeRouteLibId = null;

    if (state.routeLayersGroup) {
      state.routeLayersGroup.clearLayers();
    }
    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'none';
    }

    // Revert map markers to Red
    updateMapMarkers([], null);

    // Reset map view to default NYC framing
    state.map.setView(DEFAULT_NYC_CENTER, DEFAULT_ZOOM, { animate: true });
    state.map.closePopup();
  }

  /**
   * Main Handler: Find Libraries
   */
  function handleFindLibraries() {
    const rawText = DOM.holdingsInput.value;

    if (!rawText || !rawText.trim()) {
      alert('Please paste raw holdings text into the textarea first.');
      DOM.holdingsInput.focus();
      return;
    }

    const candidates = parseHoldingsText(rawText);
    const matchedLibraries = findMatchingLibraries(candidates);

    state.matchedLibraries = matchedLibraries;

    // Reset previous routes
    if (state.routeLayersGroup) state.routeLayersGroup.clearLayers();
    state.calculatedRoutes.clear();
    state.mostWalkableLibId = null;
    if (DOM.legendRoute) DOM.legendRoute.style.display = 'none';

    // Update UI Status Panel
    updateResultsUI(candidates, matchedLibraries);

    // Update Leaflet Map Markers & Framing
    updateMapMarkers(matchedLibraries, null);

    // Calculate walking routes if user location is available
    if (matchedLibraries.length > 0) {
      if (state.userLocation) {
        calculateWalkingRoutes(matchedLibraries);
      } else {
        requestUserLocation(false);
      }
    }
  }

  /**
   * Helper: Load Sample Holdings Text
   */
  function handleLoadSample() {
    const sampleHoldings = `67th Street
Home Library
Available | 3 3333 08123 4567 | Book

53rd Street
DUE 09-20-26 | 3 3333 09876 5432 | Book

St. Agnes
Home Library
In Transit | 3 3333 11111 2222 | Book

Chatham Square
Available | 3 3333 55555 6666 | Book`;

    DOM.holdingsInput.value = sampleHoldings;
    handleFindLibraries();
  }

  /**
   * Event Listeners Registration
   */
  function registerEventListeners() {
    DOM.findBtn.addEventListener('click', handleFindLibraries);
    DOM.resetBtn.addEventListener('click', handleReset);
    DOM.sampleBtn.addEventListener('click', handleLoadSample);
    if (DOM.locateBtn) {
      DOM.locateBtn.addEventListener('click', () => requestUserLocation(true));
    }
    window.addEventListener('resize', () => {
      if (state.map) state.map.invalidateSize();
    });
  }

  /**
   * Initialize Application
   */
  async function initApp() {
    initMap();
    registerEventListeners();
    await loadLibraryData();
    plotInitialMarkers();
    requestUserLocation(false);
  }

  // Launch on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();
