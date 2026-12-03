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
  const NYC_BOUNDS = {
    minLng: -74.27,
    minLat: 40.49,
    maxLng: -73.68,
    maxLat: 40.92
  };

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
    deviceLocation: null, // { lat, lng } actual GPS coordinates
    customLocation: null, // { lat, lng } custom origin chosen by clicking map
    activeLocation: null, // { lat, lng } active origin for directions (must be in NYC)
    isOutsideNYC: false, // true if device location is outside NYC limits
    userMarker: null, // Leaflet marker for GPS location
    customMarker: null, // Leaflet marker for custom clicked origin
    routeLayersGroup: null, // FeatureGroup for route polyline layers
    calculatedRoutes: new Map(), // libId -> { duration, distance, direct_miles, geojson, rank }
    mostWalkableLibId: null,
    activeRouteLibId: null,
    routingAbortController: null
  };

  // Backward compatibility alias for userLocation
  Object.defineProperty(state, 'userLocation', {
    get() {
      return this.activeLocation;
    },
    set(val) {
      this.activeLocation = val;
    }
  });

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
    legendUserItem: document.getElementById('legend-user-item'),
    legendUserLabel: document.getElementById('legend-user-label'),
    mapNoticeBanner: document.getElementById('map-notice-banner'),
    mapNoticeText: document.getElementById('map-notice-text'),
    mapNoticeActions: document.getElementById('map-notice-actions'),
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
   * Helper: Check if coordinates are within NYC bounding box [-74.27, 40.49, -73.68, 40.92]
   */
  function isWithinNYC(lat, lng) {
    if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) {
      return false;
    }
    return (
      lng >= NYC_BOUNDS.minLng &&
      lng <= NYC_BOUNDS.maxLng &&
      lat >= NYC_BOUNDS.minLat &&
      lat <= NYC_BOUNDS.maxLat
    );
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
    const miles = meters * 0.000621371;
    if (miles < 0.05) return '< 0.1 mi';
    return `${miles.toFixed(1)} mi`;
  }

  /**
   * Helper: Format route distance (from routeInfo object) to miles
   */
  function formatRouteDistance(routeInfo) {
    if (!routeInfo) return '';
    if (typeof routeInfo.distance === 'number' && !isNaN(routeInfo.distance) && routeInfo.distance > 0) {
      return formatDistance(routeInfo.distance);
    }
    if (typeof routeInfo.direct_miles === 'number' && !isNaN(routeInfo.direct_miles) && routeInfo.direct_miles > 0) {
      const miles = routeInfo.direct_miles;
      if (miles < 0.05) return '< 0.1 mi';
      return `${miles.toFixed(1)} mi`;
    }
    return '';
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
   * Create SVG Map Pin Icon for Custom Starting Point
   */
  function createCustomOriginIcon() {
    const svgPath = 'M12 0C7.58 0 4 3.58 4 8c0 5.25 7 13 8 16 1-3 8-10.75 8-16 0-4.42-3.58-8-8-8zm0 11c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3z';
    const htmlContent = `
      <div class="custom-pin pin-origin">
        <div class="origin-badge-pill">Start</div>
        <div class="origin-pulse-ring"></div>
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

    if (state.activeLocation && typeof state.activeLocation.lat === 'number' && typeof state.activeLocation.lng === 'number') {
      const originParam = `origin=${state.activeLocation.lat},${state.activeLocation.lng}`;
      return `${baseUrl}&${originParam}&${destParam}&${modeParam}`;
    }

    return `${baseUrl}&${destParam}&${modeParam}`;
  }

  /**
   * Generate Leaflet Popup Content HTML
   */
  function buildPopupHtml(lib, isMatched) {
    const isClosest = isMatched && state.activeLocation && (state.mostWalkableLibId === lib.id);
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
    if (routeInfo && isMatched && state.activeLocation) {
      const distStr = formatRouteDistance(routeInfo);
      if (distStr) {
        routeBadgeHtml = `
          <div class="popup-route-badge ${isClosest ? 'closest' : ''}">
            🚶 ${isClosest ? '★ ' : ''}${distStr} walk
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
   * Update the subtle notice banner above the map
   */
  function updateNoticeBanner(type = null, customText = null) {
    if (!DOM.mapNoticeBanner) return;

    if (!type) {
      DOM.mapNoticeBanner.className = 'map-notice-banner hidden';
      if (DOM.mapNoticeText) DOM.mapNoticeText.textContent = '';
      if (DOM.mapNoticeActions) DOM.mapNoticeActions.innerHTML = '';
      return;
    }

    if (type === 'out-of-city') {
      DOM.mapNoticeBanner.className = 'map-notice-banner notice-out-of-city';
      if (DOM.mapNoticeText) {
        DOM.mapNoticeText.textContent = customText || "You are outside New York City, so directions are not shown. Click any point on the map to calculate directions from there.";
      }
      if (DOM.mapNoticeActions) DOM.mapNoticeActions.innerHTML = '';
    } else if (type === 'custom-origin') {
      DOM.mapNoticeBanner.className = 'map-notice-banner notice-custom-origin';
      if (DOM.mapNoticeText) {
        DOM.mapNoticeText.textContent = customText || 'Calculating directions from selected starting point.';
      }
      const resetLabel = state.deviceLocation ? 'Reset to Original Location' : 'Clear Starting Point';
      if (DOM.mapNoticeActions) {
        DOM.mapNoticeActions.innerHTML = `
          <button id="btn-banner-reset-origin" class="btn-notice-action" type="button">
            ${escapeHtml(resetLabel)}
          </button>
        `;
        const bannerResetBtn = document.getElementById('btn-banner-reset-origin');
        if (bannerResetBtn) {
          bannerResetBtn.addEventListener('click', resetToOriginalLocation);
        }
      }
    }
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
        state.deviceLocation = { lat, lng };

        const inNYC = isWithinNYC(lat, lng);
        state.isOutsideNYC = !inNYC;

        // If user has already chosen a custom starting point on the map, do not override
        if (state.customLocation) {
          return;
        }

        if (inNYC) {
          state.activeLocation = state.deviceLocation;
          updateUserLocationMarker(lat, lng);
          updateNoticeBanner(null);
          updateAllMarkerPopups();

          if (panToUser && state.map) {
            state.map.setView([lat, lng], 14, { animate: true });
          }

          // If matched libraries are already displayed, calculate walking routes
          if (state.matchedLibraries.length > 0 && state.calculatedRoutes.size === 0) {
            calculateWalkingRoutes(state.matchedLibraries);
          }
        } else {
          // Outside NYC city limits: do not show directions, only display normal map of libraries
          state.activeLocation = null;
          if (state.userMarker && state.map) {
            state.map.removeLayer(state.userMarker);
            state.userMarker = null;
          }
          clearWalkingRoutes();
          updateNoticeBanner('out-of-city');
          updateAllMarkerPopups();
          updateResultsUIWithRoutes();

          if (panToUser && state.map) {
            // Keep map framed on NYC libraries
            state.map.setView(DEFAULT_NYC_CENTER, DEFAULT_ZOOM, { animate: true });
          }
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

    if (!isWithinNYC(lat, lng)) {
      if (state.userMarker) {
        state.map.removeLayer(state.userMarker);
        state.userMarker = null;
      }
      return;
    }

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
   * Set custom starting point from clicked map point
   */
  function setCustomLocation(lat, lng) {
    state.customLocation = { lat, lng };
    state.activeLocation = state.customLocation;

    // Update or create custom origin marker
    if (state.customMarker) {
      state.customMarker.setLatLng([lat, lng]);
    } else {
      state.customMarker = L.marker([lat, lng], {
        icon: createCustomOriginIcon(),
        title: 'Starting Point',
        zIndexOffset: 2500
      }).addTo(state.map);
    }

    state.customMarker.bindPopup(buildCustomOriginPopupHtml(lat, lng));

    state.customMarker.off('popupopen');
    state.customMarker.on('popupopen', () => {
      const resetBtn = document.getElementById('btn-marker-reset');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          state.map.closePopup();
          resetToOriginalLocation();
        });
      }
    });

    // Update legend
    if (DOM.legendUserLabel) {
      DOM.legendUserLabel.textContent = 'Starting Point';
    }

    // Update notice banner
    updateNoticeBanner('custom-origin', `Calculating directions from selected starting point (${lat.toFixed(4)}, ${lng.toFixed(4)}).`);

    // Update all library popups with new origin
    updateAllMarkerPopups();

    // Recalculate routes if libraries matched
    if (state.matchedLibraries.length > 0) {
      calculateWalkingRoutes(state.matchedLibraries);
    } else {
      updateResultsUIWithRoutes();
    }
  }

  /**
   * Build HTML for Custom Starting Point Marker Popup
   */
  function buildCustomOriginPopupHtml(lat, lng) {
    const canReset = !!state.deviceLocation;
    const resetLabel = canReset ? 'Reset to Original Location' : 'Clear Starting Point';
    return `
      <div class="popup-card">
        <span class="popup-badge badge-matched" style="background: rgba(99,102,241,0.2); color: #a5b4fc; border-color: rgba(99,102,241,0.4);">
          Custom Starting Point
        </span>
        <h3 class="popup-title">Starting Point</h3>
        <div class="popup-info">
          Directions to matched libraries are calculated from this point.<br>
          <span style="font-size: 0.8rem; color: #94a3b8;">Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}</span>
        </div>
        <div class="popup-actions" style="margin-top: 10px;">
          <button id="btn-marker-reset" class="btn btn-secondary btn-sm" type="button" style="width: 100%; justify-content: center; font-size: 0.8rem; padding: 7px 12px;">
            ${escapeHtml(resetLabel)}
          </button>
        </div>
      </div>
    `;
  }

  /**
   * Reset starting point back to original user device location
   */
  function resetToOriginalLocation() {
    state.customLocation = null;

    if (state.customMarker) {
      state.map.removeLayer(state.customMarker);
      state.customMarker = null;
    }

    if (DOM.legendUserLabel) {
      DOM.legendUserLabel.textContent = 'Your Location';
    }

    if (state.deviceLocation && isWithinNYC(state.deviceLocation.lat, state.deviceLocation.lng)) {
      state.activeLocation = state.deviceLocation;
      updateNoticeBanner(null);
      updateAllMarkerPopups();
      if (state.matchedLibraries.length > 0) {
        calculateWalkingRoutes(state.matchedLibraries);
      } else {
        clearWalkingRoutes();
        updateResultsUIWithRoutes();
        updateMapMarkers([], null);
      }
    } else if (state.deviceLocation && !isWithinNYC(state.deviceLocation.lat, state.deviceLocation.lng)) {
      state.activeLocation = null;
      clearWalkingRoutes();
      updateNoticeBanner('out-of-city');
      updateAllMarkerPopups();
      updateMapMarkers(state.matchedLibraries, null);
      updateResultsUIWithRoutes();
    } else {
      state.activeLocation = null;
      clearWalkingRoutes();
      updateNoticeBanner(null);
      updateAllMarkerPopups();
      updateMapMarkers(state.matchedLibraries, null);
      updateResultsUIWithRoutes();
    }
  }

  /**
   * Clear active walking routes and calculated route state
   */
  function clearWalkingRoutes() {
    if (state.routingAbortController) {
      state.routingAbortController.abort();
    }
    if (state.routeLayersGroup) {
      state.routeLayersGroup.clearLayers();
    }
    state.calculatedRoutes.clear();
    state.mostWalkableLibId = null;
    state.activeRouteLibId = null;
    if (DOM.legendRoute) {
      DOM.legendRoute.style.display = 'none';
    }
  }

  /**
   * Handle map click event to choose custom starting point
   */
  function handleMapClick(e) {
    if (!e || !e.latlng) return;

    // Ignore clicks on markers, popups, or map controls
    if (e.originalEvent && e.originalEvent._stopped) return;
    if (e.originalEvent && e.originalEvent.target) {
      if (e.originalEvent.target.closest('.leaflet-marker-icon, .leaflet-popup, .leaflet-control')) {
        return;
      }
    }

    const lat = e.latlng.lat;
    const lng = e.latlng.lng;

    if (!isWithinNYC(lat, lng)) {
      L.popup({ offset: [0, -10] })
        .setLatLng(e.latlng)
        .setContent(`
          <div class="popup-card">
            <span class="popup-badge badge-unmatched">Outside NYC</span>
            <h3 class="popup-title">Outside NYC Limits</h3>
            <div class="popup-info">
              Selected point is outside New York City limits.<br>Directions are only available within NYC.
            </div>
          </div>
        `)
        .openOn(state.map);
      return;
    }

    const canReset = !!(state.customLocation || state.deviceLocation);
    const resetLabel = state.deviceLocation ? 'Reset to Original Location' : 'Clear Starting Point';

    const popupEl = document.createElement('div');
    popupEl.className = 'popup-card origin-select-popup';
    popupEl.innerHTML = `
      <span class="popup-badge badge-matched" style="background: rgba(99,102,241,0.2); color: #a5b4fc; border-color: rgba(99,102,241,0.4);">
        Selected Point
      </span>
      <h3 class="popup-title">Set Starting Point</h3>
      <div class="popup-info">
        <div>Coordinates: <strong>${lat.toFixed(4)}, ${lng.toFixed(4)}</strong></div>
        <div style="font-size: 0.8rem; color: #94a3b8; margin-top: 4px;">Calculate walking directions from here to matched libraries.</div>
      </div>
      <div class="popup-actions" style="margin-top: 10px;">
        <button id="btn-calc-from-point" class="btn btn-primary btn-sm" type="button" style="width: 100%; justify-content: center; font-size: 0.85rem; padding: 8px 12px;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="3 11 22 2 13 21 11 13 3 11"></polygon>
          </svg>
          Calculate Directions From Here
        </button>
        ${canReset ? `
          <button id="btn-popup-reset-origin" class="btn btn-secondary btn-sm" type="button" style="width: 100%; justify-content: center; font-size: 0.8rem; padding: 6px 12px; margin-top: 4px;">
            ${escapeHtml(resetLabel)}
          </button>
        ` : ''}
      </div>
    `;

    const clickPopup = L.popup({ offset: [0, -10] })
      .setLatLng(e.latlng)
      .setContent(popupEl)
      .openOn(state.map);

    setTimeout(() => {
      const calcBtn = document.getElementById('btn-calc-from-point');
      if (calcBtn) {
        calcBtn.addEventListener('click', () => {
          state.map.closePopup(clickPopup);
          setCustomLocation(lat, lng);
        });
      }

      const resetBtn = document.getElementById('btn-popup-reset-origin');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          state.map.closePopup(clickPopup);
          resetToOriginalLocation();
        });
      }
    }, 50);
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

    // Fit map bounds to frame matched green markers (and active origin if in NYC)
    if (matchedBounds.length > 0) {
      const allBounds = [...matchedBounds];
      if (state.activeLocation && isWithinNYC(state.activeLocation.lat, state.activeLocation.lng)) {
        allBounds.push([state.activeLocation.lat, state.activeLocation.lng]);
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
    if (!state.activeLocation || !isWithinNYC(state.activeLocation.lat, state.activeLocation.lng) || !matchedLibraries || matchedLibraries.length === 0) {
      return;
    }

    if (state.routingAbortController) {
      state.routingAbortController.abort();
    }
    state.routingAbortController = new AbortController();
    const signal = state.routingAbortController.signal;

    const uLat = state.activeLocation.lat;
    const uLng = state.activeLocation.lng;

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
          fetchedViaPhp = data.top_libraries.some(item => Boolean(item && item.geojson));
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

      // Identify closest branch by shortest walking distance (or duration)
      let bestLibId = tentativeClosestId;
      let minDistance = Infinity;

      matchedLibraries.forEach(lib => {
        const info = state.calculatedRoutes.get(lib.id);
        if (info) {
          const dist = (typeof info.distance === 'number' && info.distance > 0)
            ? info.distance
            : (typeof info.duration === 'number' ? info.duration : Infinity);
          if (dist < minDistance) {
            minDistance = dist;
            bestLibId = lib.id;
          }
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
    if (!state.map || !state.activeLocation || !isWithinNYC(state.activeLocation.lat, state.activeLocation.lng)) return;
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
      const uLat = state.activeLocation.lat;
      const uLng = state.activeLocation.lng;
      const rank = routeInfo.rank || 4;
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
        const distStr = formatRouteDistance(routeInfo);
        if (distStr) {
          routeLayer.bindTooltip(`🚶 ${escapeHtml(targetLib.name)}: ${distStr} walk`, { sticky: true });
        }
        routeLayer.addTo(state.routeLayersGroup);
      } else {
        const line = L.polyline([[uLat, uLng], [targetLib.lat, targetLib.lng]], {
          color: '#10b981',
          weight: 4,
          dashArray: '6, 8',
          opacity: 0.85
        });
        const distStr = formatRouteDistance(routeInfo);
        line.bindTooltip(`🚶 ${escapeHtml(targetLib.name)}${distStr ? `: ${distStr} walk` : ''}`, { sticky: true });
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
        const isClosest = state.activeLocation && (state.mostWalkableLibId === lib.id);
        const route = state.activeLocation ? state.calculatedRoutes.get(lib.id) : null;
        let badgeHtml = '';

        if (route) {
          const distStr = formatRouteDistance(route);
          if (isClosest) {
            badgeHtml = `<span class="tag-walk-badge">★ Closest${distStr ? ` &bull; ${distStr}` : ''}</span>`;
          } else if (distStr) {
            badgeHtml = `<span class="tag-walk-badge">${distStr}</span>`;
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
          if (state.activeLocation) {
            drawWalkingRoute(libId);
          }
          state.map.setView([record.library.lat, record.library.lng], 15, { animate: true });
          record.marker.openPopup();
        }
      });
    });

    // Subtly append closest branch summary to status badge if available and active origin is set
    const existingNote = DOM.statusBadge.querySelector('.status-walkable-note');
    if (existingNote) {
      existingNote.remove();
    }
    if (state.activeLocation && state.mostWalkableLibId) {
      const closestLib = state.libraries.find(l => l.id === state.mostWalkableLibId);
      const route = state.calculatedRoutes.get(state.mostWalkableLibId);
      if (closestLib && route) {
        const distStr = formatRouteDistance(route);
        const noteEl = document.createElement('span');
        noteEl.className = 'status-walkable-note';
        noteEl.innerHTML = `Closest: <strong>${escapeHtml(closestLib.name)}</strong>${distStr ? ` (~${distStr} walk)` : ''}`;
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
    clearWalkingRoutes();

    if (state.customLocation) {
      resetToOriginalLocation();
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
    clearWalkingRoutes();

    // Update UI Status Panel
    updateResultsUI(candidates, matchedLibraries);

    // Update Leaflet Map Markers & Framing
    updateMapMarkers(matchedLibraries, null);

    // Calculate walking routes if active origin in NYC is available
    if (matchedLibraries.length > 0) {
      if (state.activeLocation && isWithinNYC(state.activeLocation.lat, state.activeLocation.lng)) {
        calculateWalkingRoutes(matchedLibraries);
      } else if (!state.deviceLocation && !state.customLocation) {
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
      DOM.locateBtn.addEventListener('click', () => {
        if (state.customLocation) {
          resetToOriginalLocation();
        }
        requestUserLocation(true);
      });
    }
    if (state.map) {
      state.map.on('click', handleMapClick);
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
