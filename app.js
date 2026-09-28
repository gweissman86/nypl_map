/**
 * NYPL Holdings Library Finder
 * Vanilla JavaScript Module
 * OpenRouteService Walking Route & Leaflet Map Integration
 * Compact Floating Overlay Architecture
 */

(function () {
  'use strict';

  // Constants
  const DEFAULT_NYC_CENTER = [40.7128, -74.0060];
  const DEFAULT_ZOOM = 11;
  const NYPL_BASE_URL = 'https://www.nypl.org';

  // Top 3 Route visual configurations
  const ROUTE_CONFIGS = [
    { rank: 1, color: '#10b981', weight: 6, opacity: 0.9, name: 'Closest' },
    { rank: 2, color: '#06b6d4', weight: 5, opacity: 0.85, name: '2nd Closest' },
    { rank: 3, color: '#8b5cf6', weight: 5, opacity: 0.85, name: '3rd Closest' }
  ];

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
    routeLayersGroup: null, // L.featureGroup holding polyline route layers
    routingAbortController: null,
    calculatedRoutes: new Map(), // libId -> routeData { rank, duration, distance, direct_miles, geojson, route_found }
    isLocationDenied: false
  };

  // DOM Elements
  const DOM = {
    searchPanel: document.getElementById('search-panel'),
    toggleSearchBtn: document.getElementById('toggle-search-btn'),
    holdingsInput: document.getElementById('holdings-input'),
    findBtn: document.getElementById('find-btn'),
    sampleBtn: document.getElementById('sample-btn'),
    resetBtn: document.getElementById('reset-btn'),
    locateBtn: document.getElementById('locate-btn'),
    resultsPanel: document.getElementById('results-panel'),
    toggleResultsBtn: document.getElementById('toggle-results-btn'),
    drawerHandle: document.getElementById('drawer-handle'),
    resultsPeekSummary: document.getElementById('results-peek-summary'),
    routeLoadingIndicator: document.getElementById('route-loading-indicator'),
    statusBadge: document.getElementById('status-badge'),
    routeStatusIndicator: document.getElementById('route-status-indicator'),
    matchedTags: document.getElementById('matched-tags'),
    matchedCards: document.getElementById('matched-cards'),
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
   * Helper: Format walking duration (seconds) into human-readable string
   */
  function formatDuration(seconds) {
    if (typeof seconds !== 'number' || isNaN(seconds) || seconds <= 0) return 'N/A';
    const mins = Math.round(seconds / 60);
    if (mins < 1) return '< 1 min';
    if (mins >= 60) {
      const hours = Math.floor(mins / 60);
      const remMins = mins % 60;
      return remMins > 0 ? `${hours} hr ${remMins} min` : `${hours} hr`;
    }
    return `${mins} min walk`;
  }

  /**
   * Helper: Format walking distance (meters) into miles
   */
  function formatDistance(meters) {
    if (typeof meters !== 'number' || isNaN(meters) || meters <= 0) return 'N/A';
    const miles = (meters * 0.000621371).toFixed(1);
    return `${miles} mi`;
  }

  /**
   * Create SVG Map Pin Icon
   */
  function createPinIcon(isMatched = false) {
    const colorClass = isMatched ? 'pin-green' : 'pin-red';
    const svgPath = 'M12 0C7.58 0 4 3.58 4 8c0 5.25 7 13 8 16 1-3 8-10.75 8-16 0-4.42-3.58-8-8-8zm0 11c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3z';

    const htmlContent = `
      <div class="custom-pin ${colorClass}">
        ${isMatched ? '<div class="pulse-ring"></div>' : ''}
        <svg class="pin-svg" viewBox="0 0 24 24" width="26" height="34" fill="currentColor">
          <path d="${svgPath}"/>
        </svg>
      </div>
    `;

    return L.divIcon({
      className: 'custom-leaflet-marker',
      html: htmlContent,
      iconSize: [26, 34],
      iconAnchor: [13, 34],
      popupAnchor: [0, -34]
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
      alert('Could not load library data (data.json). Make sure you are running a local web server.');
    }
  }

  /**
   * Parse column-oriented or standard array data.json
   */
  function parseDataJson(rawData) {
    const libraries = [];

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
    } else if (Array.isArray(rawData)) {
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
   * Initialize Fullscreen Leaflet Map
   */
  function initMap() {
    state.map = L.map(DOM.mapContainer, {
      center: DEFAULT_NYC_CENTER,
      zoom: DEFAULT_ZOOM,
      zoomControl: false // Disable top-left zoom control to prevent overlap with floating panels
    });

    // Add Leaflet zoom control cleanly to bottom-right
    L.control.zoom({ position: 'bottom-right' }).addTo(state.map);

    // OpenStreetMap Tile Layer
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(state.map);

    // FeatureGroup for walking route polylines
    state.routeLayersGroup = L.featureGroup().addTo(state.map);

    plotInitialMarkers();
    requestUserLocation(false);
  }

  /**
   * Plot initial Red markers for all libraries
   */
  function plotInitialMarkers() {
    state.markersMap.clear();

    state.libraries.forEach(lib => {
      const marker = L.marker([lib.lat, lib.lng], {
        icon: createPinIcon(false),
        title: lib.name
      });

      marker.bindPopup(buildPopupHtml(lib, false));

      // Click on map marker expands corresponding card in overlay
      marker.on('click', () => {
        highlightCard(lib.id, true);
      });

      marker.addTo(state.map);

      state.markersMap.set(lib.id, {
        library: lib,
        marker: marker,
        isMatched: false
      });
    });
  }

  /**
   * Build Google Maps directions URL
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
    const badgeClass = isMatched ? 'badge-matched' : 'badge-unmatched';
    const sysLookup = {
      'Brooklyn': 'BPL',
      'Queens': 'QPL'
    };
    const libSys = sysLookup[lib.locality] || 'NYPL';
    const badgeText = isMatched ? 'Matched Branch' : `${libSys} Location`;
    const walkingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'walking');

    let routeSnippetHtml = '';
    const routeInfo = state.calculatedRoutes.get(lib.id);
    if (routeInfo) {
      if (routeInfo.route_found && routeInfo.duration) {
        const timeStr = formatDuration(routeInfo.duration);
        const distStr = formatDistance(routeInfo.distance);
        routeSnippetHtml = `
          <div style="margin-top: 4px; padding: 3px 6px; background: rgba(16,185,129,0.15); border: 1px solid rgba(16,185,129,0.3); border-radius: 4px; font-size: 0.75rem; color: #6ee7b7;">
            <strong>#${routeInfo.rank}</strong> &bull; 🚶 ${distStr} &bull; ${timeStr}
          </div>
        `;
      } else if (routeInfo.direct_miles) {
        routeSnippetHtml = `
          <div style="margin-top: 4px; padding: 3px 6px; background: rgba(245,158,11,0.15); border: 1px solid rgba(245,158,11,0.3); border-radius: 4px; font-size: 0.725rem; color: #fcd34d;">
            ~${routeInfo.direct_miles} mi (Direct distance)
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
          ${routeSnippetHtml}
        </div>
        <div class="popup-actions">
          <a href="${escapeHtml(walkingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="popup-directions-link">
            Walking Directions &rarr;
          </a>
          <a href="${escapeHtml(lib.fullUrl)}" target="_blank" rel="noopener noreferrer" class="popup-link">
            Visit ${libSys} Page &rarr;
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
      state.isLocationDenied = true;
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const lat = position.coords.latitude;
        const lng = position.coords.longitude;
        state.userLocation = { lat, lng };
        state.isLocationDenied = false;

        updateUserLocationMarker(lat, lng);
        updateAllMarkerPopups();

        if (panToUser && state.map) {
          state.map.setView([lat, lng], 14, { animate: true });
        }

        // If matched libraries are already displayed and routes haven't been calculated yet, compute them now
        if (state.matchedLibraries.length > 0 && state.calculatedRoutes.size === 0) {
          renderInitialCards(state.matchedLibraries, true);
          calculateWalkingRoutes(state.matchedLibraries);
        }
      },
      (error) => {
        console.warn('Geolocation access denied or failed:', error.message);
        state.isLocationDenied = true;
        if (panToUser) {
          alert('Could not access location. Please ensure location permissions are enabled in your browser.');
        }

        if (state.matchedLibraries.length > 0 && state.calculatedRoutes.size === 0) {
          renderInitialCards(state.matchedLibraries, false);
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
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        popupAnchor: [0, -11]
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
          <div class="popup-info">${lat.toFixed(4)}, ${lng.toFixed(4)}</div>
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
  function updateMapMarkers(matchedLibraries) {
    const matchedIds = new Set(matchedLibraries.map(l => l.id));
    const matchedBounds = [];

    state.markersMap.forEach((record, libId) => {
      const isMatched = matchedIds.has(libId);
      record.isMatched = isMatched;

      record.marker.setIcon(createPinIcon(isMatched));
      record.marker.setPopupContent(buildPopupHtml(record.library, isMatched));

      if (isMatched) {
        record.marker.setZIndexOffset(1000);
        matchedBounds.push([record.library.lat, record.library.lng]);
      } else {
        record.marker.setZIndexOffset(0);
      }
    });

    if (matchedBounds.length > 0) {
      if (matchedBounds.length === 1) {
        state.map.setView(matchedBounds[0], 14, { animate: true });
      } else {
        const bounds = L.latLngBounds(matchedBounds);
        state.map.fitBounds(bounds, {
          padding: [80, 80],
          maxZoom: 15,
          animate: true
        });
      }
    }
  }

  /**
   * Focus on a library on the map & open its popup
   */
  function focusLibraryOnMap(libId) {
    const record = state.markersMap.get(libId);
    if (!record || !state.map) return;

    state.map.setView([record.library.lat, record.library.lng], 15, { animate: true });
    record.marker.openPopup();
    highlightCard(libId, false);
  }

  /**
   * Visually highlight and expand a compact library card
   */
  function highlightCard(libId, expand = false) {
    const cardEl = DOM.matchedCards.querySelector(`.compact-card[data-lib-id="${CSS.escape(libId)}"]`);
    if (cardEl) {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (expand) {
        cardEl.classList.add('expanded');
      }
      cardEl.style.boxShadow = '0 0 0 2px #6366f1';
      setTimeout(() => {
        cardEl.style.boxShadow = '';
      }, 1500);
    }
  }

  /**
   * STEP 1: Render Initial Compact Library Cards (Instant Load with Placeholders)
   * Condensed single-line items with secondary details hidden by default
   */
  function renderInitialCards(matchedLibraries, isCalculatingRoutes = false) {
    if (!matchedLibraries || matchedLibraries.length === 0) {
      DOM.matchedCards.innerHTML = '';
      DOM.routeLoadingIndicator.classList.add('hidden');
      return;
    }

    if (isCalculatingRoutes && state.userLocation) {
      DOM.routeLoadingIndicator.classList.remove('hidden');
    } else {
      DOM.routeLoadingIndicator.classList.add('hidden');
    }

    const sysLookup = {
      'Brooklyn': 'BPL',
      'Queens': 'QPL'
    };

    DOM.matchedCards.innerHTML = matchedLibraries
      .map((lib, idx) => {
        const libSys = sysLookup[lib.locality] || 'NYPL';
        const walkingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'walking');

        let metricsText = 'Route pending...';
        if (isCalculatingRoutes && state.userLocation) {
          metricsText = 'Calculating route...';
        } else if (!state.userLocation) {
          metricsText = 'Location disabled';
        }

        return `
          <div class="compact-card" data-lib-id="${escapeHtml(lib.id)}">
            <div class="compact-card-summary" data-toggle-card="${escapeHtml(lib.id)}">
              <span class="compact-rank-pill rank-other">#${idx + 1}</span>
              <span class="compact-name" title="${escapeHtml(lib.name)}">${escapeHtml(lib.name)}</span>
              <span class="compact-sep">&mdash;</span>
              <span class="compact-metrics" id="compact-metric-${escapeHtml(lib.id)}">${metricsText}</span>
              <span class="compact-expand-arrow">&#9662;</span>
            </div>
            <div class="compact-card-details">
              <div class="compact-address">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                  <circle cx="12" cy="10" r="3"></circle>
                </svg>
                <span>${escapeHtml(lib.address_line1)}, ${escapeHtml(lib.locality)}</span>
              </div>
              <div class="compact-actions">
                <button class="btn-compact-focus" data-focus-lib="${escapeHtml(lib.id)}" type="button">
                  Focus Pin
                </button>
                <a href="${escapeHtml(walkingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">
                  Directions &rarr;
                </a>
                <a href="${escapeHtml(lib.fullUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">
                  ${libSys} Page &rarr;
                </a>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    attachCompactCardListeners();
  }

  /**
   * STEP 2 & 3: Asynchronously fetch walking routes from PHP backend proxy
   */
  async function calculateWalkingRoutes(matchedLibraries) {
    if (!state.userLocation) {
      console.log('Skipping route calculation: user location is not available.');
      return;
    }

    if (!matchedLibraries || matchedLibraries.length === 0) return;

    if (state.routingAbortController) {
      state.routingAbortController.abort();
    }
    state.routingAbortController = new AbortController();
    const signal = state.routingAbortController.signal;

    DOM.routeLoadingIndicator.classList.remove('hidden');
    DOM.routeStatusIndicator.className = 'compact-route-badge loading';
    DOM.routeStatusIndicator.innerHTML = `
      <span class="route-spinner mini"></span>
      Routing...
    `;

    // CRITICAL COORDINATE ORDER GUARDRAIL:
    // Leaflet uses [lat, lng]. The PHP proxy explicitly converts to ORS [lng, lat].
    const payload = {
      user_location: {
        lat: state.userLocation.lat,
        lng: state.userLocation.lng
      },
      libraries: matchedLibraries.map(lib => ({
        id: lib.id,
        name: lib.name,
        address_line1: lib.address_line1,
        locality: lib.locality,
        postal_code: lib.postal_code,
        fullUrl: lib.fullUrl,
        lat: lib.lat,
        lng: lib.lng
      }))
    };

    try {
      const response = await fetch('route.php', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal
      });

      if (!response.ok) {
        throw new Error(`HTTP error ${response.status}`);
      }

      const result = await response.json();

      if (!result.success || result.fallback) {
        console.warn('ORS Route API fallback requested by backend:', result.error);
        applyHaversineFallback(matchedLibraries);
        return;
      }

      applyRouteResults(matchedLibraries, result);

    } catch (err) {
      if (err.name === 'AbortError') {
        console.log('Routing request aborted.');
        return;
      }

      console.error('Walking routes fetch failed:', err);
      applyHaversineFallback(matchedLibraries);
    } finally {
      DOM.routeLoadingIndicator.classList.add('hidden');
    }
  }

  /**
   * STEP 3: Apply Route Results & Draw Leaflet Polylines
   */
  function applyRouteResults(matchedLibraries, result) {
    state.calculatedRoutes.clear();
    state.routeLayersGroup.clearLayers();

    const topLibraries = result.top_libraries || [];
    const otherLibraries = result.other_libraries || [];

    topLibraries.forEach(item => {
      state.calculatedRoutes.set(item.library.id, item);
    });
    otherLibraries.forEach(item => {
      state.calculatedRoutes.set(item.library.id, item);
    });

    // Update Route Status Indicator
    DOM.routeStatusIndicator.className = 'compact-route-badge success';
    const topCount = Math.min(topLibraries.length, 3);
    DOM.routeStatusIndicator.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
      Top ${topCount} Routes Ready
    `;

    // Draw Leaflet polylines for top 3 libraries
    const routeBounds = [];
    topLibraries.forEach((topItem) => {
      const rank = topItem.rank;
      const config = ROUTE_CONFIGS[rank - 1] || ROUTE_CONFIGS[0];

      if (topItem.geojson && topItem.geojson.features && topItem.geojson.features.length > 0) {
        // CRITICAL COORDINATE ORDER GUARDRAIL:
        // Explicitly invert coordinate pairs [lng, lat] -> [lat, lng]
        const routeLayer = L.geoJSON(topItem.geojson, {
          coordsToLatLng: function (coords) {
            return L.latLng(coords[1], coords[0]);
          },
          style: function () {
            return {
              color: config.color,
              weight: config.weight,
              opacity: config.opacity,
              lineCap: 'round',
              lineJoin: 'round'
            };
          }
        });

        const timeStr = formatDuration(topItem.duration);
        const distStr = formatDistance(topItem.distance);

        routeLayer.bindTooltip(`
          <strong>${escapeHtml(topItem.library.name)}</strong><br>
          <span style="color: ${config.color}; font-weight: 700;">#${rank} ${config.name}</span> &bull; 🚶 ${distStr} • ${timeStr}
        `, {
          sticky: true,
          className: 'route-tooltip'
        });

        routeLayer.on('click', () => {
          focusLibraryOnMap(topItem.library.id);
          highlightCard(topItem.library.id, true);
        });

        state.routeLayersGroup.addLayer(routeLayer);
        routeBounds.push(routeLayer.getBounds());
      }
    });

    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'inline-flex';
    }

    updateAllMarkerPopups();
    renderCalculatedCards(matchedLibraries, topLibraries, otherLibraries);

    // Populate mobile peek summary line
    if (topLibraries.length > 0) {
      const top1 = topLibraries[0];
      const timeStr = formatDuration(top1.duration);
      const distStr = formatDistance(top1.distance);
      DOM.resultsPeekSummary.innerHTML = `
        Closest: <strong>${escapeHtml(top1.library.name)}</strong> &mdash; ${distStr} • ${timeStr}
      `;
      DOM.resultsPeekSummary.classList.remove('hidden');
    }

    if (routeBounds.length > 0 && state.userLocation) {
      const combinedBounds = L.latLngBounds([
        [state.userLocation.lat, state.userLocation.lng]
      ]);
      routeBounds.forEach(b => combinedBounds.extend(b));
      state.map.fitBounds(combinedBounds, {
        padding: [80, 80],
        maxZoom: 15,
        animate: true
      });
    }
  }

  /**
   * STEP 2 (REFINED): Render Standardized Condensed Top-3 Cards
   * Single-line items: [Library Name] — 0.4 mi • 8 min walk
   * Secondary details collapsed by default; expands on click/hover or map pin click
   */
  function renderCalculatedCards(matchedLibraries, topLibraries, otherLibraries) {
    const sysLookup = {
      'Brooklyn': 'BPL',
      'Queens': 'QPL'
    };

    const allRanked = [...topLibraries, ...otherLibraries];
    const rankedLibIds = new Set(allRanked.map(item => item.library.id));
    const unranked = matchedLibraries.filter(lib => !rankedLibIds.has(lib.id));

    const htmlCards = [];

    allRanked.forEach(item => {
      const lib = item.library;
      const rank = item.rank;
      const isTop3 = rank <= 3;
      const libSys = sysLookup[lib.locality] || 'NYPL';
      const walkingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'walking');

      const rankClass = isTop3 ? `rank-${rank}` : 'rank-other';

      let metricsText = '';
      let metricsClass = rankClass;

      if (item.route_found && typeof item.duration === 'number') {
        const timeStr = formatDuration(item.duration);
        const distStr = formatDistance(item.distance);
        metricsText = `${distStr} &bull; ${timeStr}`;
      } else {
        const directMiles = item.direct_miles || (state.userLocation ? calculateHaversineMiles(state.userLocation.lat, state.userLocation.lng, lib.lat, lib.lng).toFixed(1) : 'N/A');
        metricsText = `~${directMiles} mi (Direct)`;
        metricsClass = 'fallback';
      }

      htmlCards.push(`
        <div class="compact-card ${rankClass} ${isTop3 ? 'is-top3' : ''}" data-lib-id="${escapeHtml(lib.id)}">
          <div class="compact-card-summary" data-toggle-card="${escapeHtml(lib.id)}">
            <span class="compact-rank-pill ${rankClass}">#${rank}</span>
            <span class="compact-name" title="${escapeHtml(lib.name)}">${escapeHtml(lib.name)}</span>
            <span class="compact-sep">&mdash;</span>
            <span class="compact-metrics ${metricsClass}">${metricsText}</span>
            <span class="compact-expand-arrow">&#9662;</span>
          </div>
          <div class="compact-card-details">
            <div class="compact-address">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                <circle cx="12" cy="10" r="3"></circle>
              </svg>
              <span>${escapeHtml(lib.address_line1)}, ${escapeHtml(lib.locality)}</span>
            </div>
            <div class="compact-actions">
              <button class="btn-compact-focus" data-focus-lib="${escapeHtml(lib.id)}" type="button">
                Focus Pin
              </button>
              <a href="${escapeHtml(walkingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">
                Directions &rarr;
              </a>
              <a href="${escapeHtml(lib.fullUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">
                ${libSys} Page &rarr;
              </a>
            </div>
          </div>
        </div>
      `);
    });

    unranked.forEach((lib, i) => {
      const libSys = sysLookup[lib.locality] || 'NYPL';
      const walkingDirectionsUrl = buildDirectionsUrl(lib.lat, lib.lng, 'walking');

      htmlCards.push(`
        <div class="compact-card" data-lib-id="${escapeHtml(lib.id)}">
          <div class="compact-card-summary" data-toggle-card="${escapeHtml(lib.id)}">
            <span class="compact-rank-pill rank-other">#${allRanked.length + i + 1}</span>
            <span class="compact-name" title="${escapeHtml(lib.name)}">${escapeHtml(lib.name)}</span>
            <span class="compact-sep">&mdash;</span>
            <span class="compact-metrics fallback">Route unavailable</span>
            <span class="compact-expand-arrow">&#9662;</span>
          </div>
          <div class="compact-card-details">
            <div class="compact-address">
              <span>${escapeHtml(lib.address_line1)}, ${escapeHtml(lib.locality)}</span>
            </div>
            <div class="compact-actions">
              <button class="btn-compact-focus" data-focus-lib="${escapeHtml(lib.id)}" type="button">Focus Pin</button>
              <a href="${escapeHtml(walkingDirectionsUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">Directions &rarr;</a>
              <a href="${escapeHtml(lib.fullUrl)}" target="_blank" rel="noopener noreferrer" class="compact-action-link">${libSys} Page &rarr;</a>
            </div>
          </div>
        </div>
      `);
    });

    DOM.matchedCards.innerHTML = htmlCards.join('');
    attachCompactCardListeners();
  }

  /**
   * Attach Click/Hover event listeners to compact cards
   */
  function attachCompactCardListeners() {
    // Toggle card expansion and focus pin
    DOM.matchedCards.querySelectorAll('[data-toggle-card]').forEach(summaryEl => {
      summaryEl.addEventListener('click', (e) => {
        const libId = summaryEl.getAttribute('data-toggle-card');
        const cardEl = summaryEl.closest('.compact-card');
        if (cardEl) {
          cardEl.classList.toggle('expanded');
        }
        focusLibraryOnMap(libId);
      });
    });

    // "Focus Pin" button click
    DOM.matchedCards.querySelectorAll('[data-focus-lib]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const libId = btn.getAttribute('data-focus-lib');
        focusLibraryOnMap(libId);
      });
    });

    // Hover effect to highlight route polyline
    DOM.matchedCards.querySelectorAll('.compact-card').forEach(cardEl => {
      cardEl.addEventListener('mouseenter', () => {
        const libId = cardEl.getAttribute('data-lib-id');
        highlightRoutePolyline(libId, true);
      });
      cardEl.addEventListener('mouseleave', () => {
        const libId = cardEl.getAttribute('data-lib-id');
        highlightRoutePolyline(libId, false);
      });
    });
  }

  /**
   * Temporarily highlight polyline on map
   */
  function highlightRoutePolyline(libId, highlight) {
    if (!state.routeLayersGroup) return;
    const routeInfo = state.calculatedRoutes.get(libId);
    if (!routeInfo || !routeInfo.rank || routeInfo.rank > 3) return;

    const config = ROUTE_CONFIGS[routeInfo.rank - 1];
    state.routeLayersGroup.eachLayer(layer => {
      // Find matching layer if possible
      if (layer && layer.setStyle) {
        if (highlight) {
          layer.setStyle({ weight: config.weight + 2, opacity: 1.0 });
        } else {
          layer.setStyle({ weight: config.weight, opacity: config.opacity });
        }
      }
    });
  }

  /**
   * FALLBACK MECHANISM: Haversine Straight-Line Distance Calculation
   */
  function applyHaversineFallback(matchedLibraries) {
    state.calculatedRoutes.clear();
    state.routeLayersGroup.clearLayers();

    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'none';
    }

    DOM.routeLoadingIndicator.classList.add('hidden');
    DOM.routeStatusIndicator.className = 'compact-route-badge fallback';
    DOM.routeStatusIndicator.innerHTML = `Direct dist.`;

    matchedLibraries.forEach(lib => {
      const metricEl = document.getElementById(`compact-metric-${lib.id}`);
      if (metricEl) {
        if (state.userLocation && typeof state.userLocation.lat === 'number' && typeof state.userLocation.lng === 'number') {
          const directMiles = calculateHaversineMiles(
            state.userLocation.lat,
            state.userLocation.lng,
            lib.lat,
            lib.lng
          );

          metricEl.className = 'compact-metrics fallback';
          metricEl.innerHTML = `~${directMiles.toFixed(1)} mi (Direct distance - walking route unavailable)`;

          state.calculatedRoutes.set(lib.id, {
            rank: null,
            direct_miles: directMiles.toFixed(1),
            route_found: false,
            duration: null,
            distance: null
          });
        } else {
          metricEl.className = 'compact-metrics fallback';
          metricEl.innerHTML = `Location disabled`;
        }
      }
    });

    updateAllMarkerPopups();
  }

  /**
   * Update Status / Results Panel UI
   */
  function updateResultsUI(candidates, matchedLibraries) {
    DOM.resultsPanel.classList.remove('hidden');

    const matchCount = matchedLibraries.length;

    if (matchCount > 0) {
      DOM.statusBadge.className = 'compact-status-badge success';
      DOM.statusBadge.innerHTML = `
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        ${matchCount} branch${matchCount === 1 ? '' : 'es'}
      `;

      // Compact Tags
      DOM.matchedTags.innerHTML = matchedLibraries
        .map(lib => `
          <button class="compact-tag" data-tag-lib="${escapeHtml(lib.id)}" type="button">
            <span class="tag-dot"></span>
            ${escapeHtml(lib.name)}
          </button>
        `)
        .join('');

      DOM.matchedTags.querySelectorAll('[data-tag-lib]').forEach(tagBtn => {
        tagBtn.addEventListener('click', () => {
          const libId = tagBtn.getAttribute('data-tag-lib');
          focusLibraryOnMap(libId);
          highlightCard(libId, true);
        });
      });

      DOM.warningMessage.classList.add('hidden');
    } else {
      DOM.statusBadge.className = 'compact-status-badge warning';
      DOM.statusBadge.innerHTML = `0 matches`;

      DOM.matchedTags.innerHTML = '';
      DOM.matchedCards.innerHTML = '';
      DOM.routeStatusIndicator.className = 'compact-route-badge hidden';
      DOM.resultsPeekSummary.classList.add('hidden');
      DOM.warningMessage.classList.remove('hidden');

      if (candidates.length > 0) {
        DOM.warningText.innerHTML = `
          Parsed ${candidates.length} name${candidates.length === 1 ? '' : 's'}, but no matches in catalog.
        `;
      } else {
        DOM.warningText.innerHTML = `
          No library branch names found in text.
        `;
      }
    }
  }

  /**
   * Reset Functionality
   */
  function handleReset() {
    DOM.holdingsInput.value = '';
    DOM.resultsPanel.classList.add('hidden');
    DOM.resultsPanel.classList.remove('drawer-expanded', 'collapsed');
    DOM.matchedTags.innerHTML = '';
    DOM.matchedCards.innerHTML = '';
    DOM.warningMessage.classList.add('hidden');
    DOM.routeStatusIndicator.className = 'compact-route-badge hidden';
    DOM.resultsPeekSummary.classList.add('hidden');
    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'none';
    }

    if (state.routingAbortController) {
      state.routingAbortController.abort();
      state.routingAbortController = null;
    }

    if (state.routeLayersGroup) {
      state.routeLayersGroup.clearLayers();
    }
    state.calculatedRoutes.clear();
    state.matchedLibraries = [];

    updateMapMarkers([]);

    state.map.setView(DEFAULT_NYC_CENTER, DEFAULT_ZOOM, { animate: true });
    state.map.closePopup();

    // Ensure search panel is open on reset
    if (DOM.searchPanel) {
      DOM.searchPanel.classList.remove('collapsed');
    }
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

    state.calculatedRoutes.clear();
    if (state.routeLayersGroup) {
      state.routeLayersGroup.clearLayers();
    }
    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'none';
    }

    updateResultsUI(candidates, matchedLibraries);
    updateMapMarkers(matchedLibraries);

    if (matchedLibraries.length > 0) {
      const shouldCalculateRoutes = Boolean(state.userLocation);
      renderInitialCards(matchedLibraries, shouldCalculateRoutes);

      // On mobile devices, collapse search panel automatically so map is visible
      if (window.innerWidth <= 768 && DOM.searchPanel) {
        DOM.searchPanel.classList.add('collapsed');
      }

      if (shouldCalculateRoutes) {
        calculateWalkingRoutes(matchedLibraries);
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
   * Toggle Search Panel (Collapse / Expand)
   */
  function toggleSearchPanel() {
    if (!DOM.searchPanel) return;
    DOM.searchPanel.classList.toggle('collapsed');
    setTimeout(() => {
      if (state.map) state.map.invalidateSize();
    }, 250);
  }

  /**
   * Toggle Results Overlay (Collapse / Expand on Desktop, Drawer on Mobile)
   */
  function toggleResultsOverlay() {
    if (!DOM.resultsPanel) return;
    if (window.innerWidth <= 768) {
      DOM.resultsPanel.classList.toggle('drawer-expanded');
    } else {
      DOM.resultsPanel.classList.toggle('collapsed');
    }
    setTimeout(() => {
      if (state.map) state.map.invalidateSize();
    }, 250);
  }

  /**
   * Touch Gesture handler for Mobile Bottom Drawer Swipe
   */
  function setupMobileDrawerGestures() {
    let startY = 0;
    let currentY = 0;

    if (!DOM.drawerHandle || !DOM.resultsPanel) return;

    DOM.drawerHandle.addEventListener('touchstart', (e) => {
      startY = e.touches[0].clientY;
      currentY = startY;
    }, { passive: true });

    DOM.drawerHandle.addEventListener('touchmove', (e) => {
      currentY = e.touches[0].clientY;
    }, { passive: true });

    DOM.drawerHandle.addEventListener('touchend', () => {
      const deltaY = currentY - startY;
      // Swiped up: expand drawer
      if (deltaY < -40) {
        DOM.resultsPanel.classList.add('drawer-expanded');
      }
      // Swiped down: collapse drawer
      else if (deltaY > 40) {
        DOM.resultsPanel.classList.remove('drawer-expanded');
      }
      // Tap: toggle
      else if (Math.abs(deltaY) < 10) {
        DOM.resultsPanel.classList.toggle('drawer-expanded');
      }
    });

    // Also allow tapping peek summary to expand
    if (DOM.resultsPeekSummary) {
      DOM.resultsPeekSummary.addEventListener('click', () => {
        DOM.resultsPanel.classList.add('drawer-expanded');
      });
    }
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

    if (DOM.toggleSearchBtn) {
      DOM.toggleSearchBtn.addEventListener('click', toggleSearchPanel);
    }

    if (DOM.toggleResultsBtn) {
      DOM.toggleResultsBtn.addEventListener('click', toggleResultsOverlay);
    }

    setupMobileDrawerGestures();

    // Re-check map size on window resize
    window.addEventListener('resize', () => {
      if (state.map) {
        state.map.invalidateSize();
      }
    });
  }

  /**
   * Initialize Application
   */
  async function initApp() {
    await loadLibraryData();
    initMap();
    registerEventListeners();
  }

  // Launch on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();
