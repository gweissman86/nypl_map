<?php
declare(strict_types=1);

/**
 * OpenRouteService (ORS) Walking Route Proxy
 * NYPL Map Integration
 */

// Set response headers
header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization');

// Handle preflight OPTIONS request
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit(0);
}

// Only accept POST requests
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode([
        'success' => false,
        'error' => 'Method not allowed. Use POST.'
    ]);
    exit(0);
}

// 1. Retrieve ORS API key from environment
$apiKey = getenv('ORS_API_KEY');
if (!$apiKey && isset($_ENV['ORS_API_KEY'])) {
    $apiKey = $_ENV['ORS_API_KEY'];
}
if (!$apiKey && isset($_SERVER['ORS_API_KEY'])) {
    $apiKey = $_SERVER['ORS_API_KEY'];
}

if (!$apiKey) {
    http_response_code(500);
    echo json_encode([
        'success' => false,
        'fallback' => true,
        'error' => 'ORS_API_KEY environment variable is not configured on the server.'
    ]);
    exit(0);
}

// 2. Parse and validate JSON input
$inputRaw = file_get_contents('php://input');
$input = json_decode($inputRaw, true);

if (!is_array($input) || !isset($input['user_location']) || !isset($input['libraries']) || !is_array($input['libraries'])) {
    http_response_code(400);
    echo json_encode([
        'success' => false,
        'error' => 'Invalid request payload. Expected { user_location: { lat, lng }, libraries: [...] }.'
    ]);
    exit(0);
}

$userLoc = $input['user_location'];
if (!isset($userLoc['lat']) || !isset($userLoc['lng']) || !is_numeric($userLoc['lat']) || !is_numeric($userLoc['lng'])) {
    http_response_code(400);
    echo json_encode([
        'success' => false,
        'error' => 'Invalid user_location coordinates. Expected numeric lat and lng.'
    ]);
    exit(0);
}

$userLat = (float)$userLoc['lat'];
$userLng = (float)$userLoc['lng'];

// CRITICAL COORDINATE ORDER GUARDRAIL:
// Leaflet uses [Latitude, Longitude] format ([lat, lng]).
// OpenRouteService (GeoJSON) strictly uses [Longitude, Latitude] format ([lng, lat]).
$userOrsCoord = [$userLng, $userLat]; // [longitude, latitude]

$rawLibraries = $input['libraries'];
$validLibraries = [];

foreach ($rawLibraries as $lib) {
    if (isset($lib['lat']) && isset($lib['lng']) && is_numeric($lib['lat']) && is_numeric($lib['lng'])) {
        $libLat = (float)$lib['lat'];
        $libLng = (float)$lib['lng'];
        $validLibraries[] = [
            'id' => (string)($lib['id'] ?? ''),
            'name' => (string)($lib['name'] ?? ''),
            'address_line1' => (string)($lib['address_line1'] ?? ''),
            'locality' => (string)($lib['locality'] ?? ''),
            'postal_code' => (string)($lib['postal_code'] ?? ''),
            'fullUrl' => (string)($lib['fullUrl'] ?? ''),
            'lat' => $libLat,
            'lng' => $libLng,
            // CRITICAL: explicitly swap coordinate order for ORS payload
            'ors_coord' => [$libLng, $libLat] // [longitude, latitude]
        ];
    }
}

$n = count($validLibraries);
if ($n === 0) {
    echo json_encode([
        'success' => true,
        'strategy' => 'none',
        'top_libraries' => [],
        'other_libraries' => []
    ]);
    exit(0);
}

/**
 * Make an HTTP POST request to OpenRouteService API
 */
function callOrsApi(string $url, array $payload, string $apiKey, int $timeout = 12): array {
    $jsonPayload = json_encode($payload);

    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $jsonPayload,
            CURLOPT_HTTPHEADER => [
                'Authorization: ' . $apiKey,
                'Content-Type: application/json; charset=utf-8',
                'Accept: application/json, application/geo+json'
            ],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => $timeout
        ]);
        $response = curl_exec($ch);
        $httpCode = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $curlErr = curl_error($ch);
        curl_close($ch);

        if ($response === false) {
            return ['ok' => false, 'code' => 0, 'error' => $curlErr ?: 'cURL request failed', 'data' => null];
        }
        $data = json_decode($response, true);
        return [
            'ok' => ($httpCode >= 200 && $httpCode < 300),
            'code' => $httpCode,
            'data' => $data,
            'error' => ($httpCode >= 400) ? ($data['error']['message'] ?? "HTTP $httpCode") : null
        ];
    } else {
        $opts = [
            'http' => [
                'method' => 'POST',
                'header' => [
                    'Authorization: ' . $apiKey,
                    'Content-Type: application/json; charset=utf-8',
                    'Accept: application/json, application/geo+json',
                    'Content-Length: ' . strlen($jsonPayload)
                ],
                'content' => $jsonPayload,
                'timeout' => $timeout,
                'ignore_errors' => true
            ]
        ];
        $context = stream_context_create($opts);
        $response = @file_get_contents($url, false, $context);

        $httpCode = 0;
        if (isset($http_response_header) && is_array($http_response_header)) {
            foreach ($http_response_header as $hdr) {
                if (preg_match('#^HTTP/\S+\s+(\d+)#i', $hdr, $matches)) {
                    $httpCode = (int)$matches[1];
                    break;
                }
            }
        }

        if ($response === false) {
            return ['ok' => false, 'code' => $httpCode, 'error' => 'Network request failed', 'data' => null];
        }

        $data = json_decode($response, true);
        return [
            'ok' => ($httpCode >= 200 && $httpCode < 300),
            'code' => $httpCode,
            'data' => $data,
            'error' => ($httpCode >= 400) ? ($data['error']['message'] ?? ($data['message'] ?? "HTTP $httpCode")) : null
        ];
    }
}

/**
 * Calculate Haversine straight-line distance in miles
 */
function haversineMiles(float $lat1, float $lon1, float $lat2, float $lon2): float {
    $r = 3958.8; // Earth radius in miles
    $dLat = deg2rad($lat2 - $lat1);
    $dLon = deg2rad($lon2 - $lon1);
    $a = sin($dLat / 2) * sin($dLat / 2) +
         cos(deg2rad($lat1)) * cos(deg2rad($lat2)) *
         sin($dLon / 2) * sin($dLon / 2);
    $c = 2 * atan2(sqrt($a), sqrt(1 - $a));
    return $r * $c;
}

try {
    $orsBaseUrl = 'https://api.heigit.org/openrouteservice/v2';
    $directionsUrl = $orsBaseUrl . '/directions/foot-walking/geojson';

    if ($n > 3) {
        // =========================================================================
        // CASE A: Total Libraries N > 3 (Matrix Optimization)
        // 1. Call ORS Matrix API (/v2/matrix/foot-walking) in ONE request:
        //    - Source: User location [lng, lat]
        //    - Destinations: All library locations [[lng, lat], ...]
        // 2. Parse returned duration matrix to identify the top 3 closest libraries.
        // 3. Sequentially fetch detailed GeoJSON routes (/v2/directions/foot-walking/geojson)
        //    ONLY for those top 3 libraries.
        // =========================================================================
        $matrixUrl = $orsBaseUrl . '/matrix/foot-walking';

        $locations = [$userOrsCoord];
        $destinations = [];
        foreach ($validLibraries as $idx => $lib) {
            $locations[] = $lib['ors_coord'];
            $destinations[] = $idx + 1; // 1-indexed destination
        }

        $matrixPayload = [
            'locations' => $locations,
            'sources' => [0],
            'destinations' => $destinations,
            'metrics' => ['duration', 'distance']
        ];

        $matrixRes = callOrsApi($matrixUrl, $matrixPayload, $apiKey);

        if (!$matrixRes['ok'] || empty($matrixRes['data']['durations'][0])) {
            $errCode = $matrixRes['code'];
            $errMsg = $matrixRes['error'] ?? 'Matrix API request failed';
            
            // Check for rate limit or API error
            echo json_encode([
                'success' => false,
                'fallback' => true,
                'code' => $errCode,
                'error' => "ORS Matrix API error ($errMsg)",
                'strategy' => 'matrix_failed'
            ]);
            exit(0);
        }

        $durations = $matrixRes['data']['durations'][0];
        $distances = $matrixRes['data']['distances'][0] ?? [];

        // Build ranked candidates list
        $rankedLibraries = [];
        foreach ($validLibraries as $idx => $lib) {
            $dur = $durations[$idx] ?? null;
            $dist = $distances[$idx] ?? null;

            // Straight-line distance as safety backup
            $directMiles = haversineMiles($userLat, $userLng, $lib['lat'], $lib['lng']);

            $rankedLibraries[] = [
                'library' => $lib,
                'duration' => is_numeric($dur) ? (float)$dur : null,
                'distance' => is_numeric($dist) ? (float)$dist : null,
                'direct_miles' => round($directMiles, 2)
            ];
        }

        // Sort libraries by duration ascending (null durations placed at the end)
        usort($rankedLibraries, function ($a, $b) {
            if ($a['duration'] !== null && $b['duration'] !== null) {
                return $a['duration'] <=> $b['duration'];
            }
            if ($a['duration'] !== null) return -1;
            if ($b['duration'] !== null) return 1;
            return $a['direct_miles'] <=> $b['direct_miles'];
        });

        // Top 3 closest libraries
        $top3Candidates = array_slice($rankedLibraries, 0, 3);
        $otherCandidates = array_slice($rankedLibraries, 3);

        $top3WithRoutes = [];

        // Fetch detailed GeoJSON routes ONLY for the top 3 libraries
        foreach ($top3Candidates as $rankIdx => $item) {
            $targetLib = $item['library'];
            $routePayload = [
                'coordinates' => [
                    $userOrsCoord,
                    $targetLib['ors_coord']
                ]
            ];

            $dirRes = callOrsApi($directionsUrl, $routePayload, $apiKey);

            if ($dirRes['ok'] && isset($dirRes['data']['features'][0])) {
                $feature = $dirRes['data']['features'][0];
                $summary = $feature['properties']['summary'] ?? [];

                $duration = $summary['duration'] ?? $item['duration'];
                $distance = $summary['distance'] ?? $item['distance'];

                $top3WithRoutes[] = [
                    'rank' => $rankIdx + 1,
                    'library' => $targetLib,
                    'duration' => $duration,
                    'distance' => $distance,
                    'direct_miles' => $item['direct_miles'],
                    'geojson' => $dirRes['data'],
                    'route_found' => true
                ];
            } else {
                // If directions GeoJSON call fails, preserve matrix metrics or fallback
                $top3WithRoutes[] = [
                    'rank' => $rankIdx + 1,
                    'library' => $targetLib,
                    'duration' => $item['duration'],
                    'distance' => $item['distance'],
                    'direct_miles' => $item['direct_miles'],
                    'geojson' => null,
                    'route_found' => false
                ];
            }
        }

        // Format other libraries for response
        $othersFormatted = [];
        foreach ($otherCandidates as $idx => $item) {
            $othersFormatted[] = [
                'rank' => 4 + $idx,
                'library' => $item['library'],
                'duration' => $item['duration'],
                'distance' => $item['distance'],
                'direct_miles' => $item['direct_miles'],
                'geojson' => null,
                'route_found' => ($item['duration'] !== null)
            ];
        }

        echo json_encode([
            'success' => true,
            'strategy' => 'matrix_top3',
            'top_libraries' => $top3WithRoutes,
            'other_libraries' => $othersFormatted
        ]);
        exit(0);

    } else {
        // =========================================================================
        // CASE B: Total Libraries N <= 3
        // 1. Skip Matrix API.
        // 2. Fetch detailed GeoJSON walking routes (/v2/directions/foot-walking/geojson)
        //    directly for all candidate libraries.
        // =========================================================================
        $candidates = [];
        $anyRouteFound = false;

        foreach ($validLibraries as $lib) {
            $routePayload = [
                'coordinates' => [
                    $userOrsCoord,
                    $lib['ors_coord']
                ]
            ];

            $dirRes = callOrsApi($directionsUrl, $routePayload, $apiKey);
            $directMiles = haversineMiles($userLat, $userLng, $lib['lat'], $lib['lng']);

            if ($dirRes['ok'] && isset($dirRes['data']['features'][0])) {
                $anyRouteFound = true;
                $feature = $dirRes['data']['features'][0];
                $summary = $feature['properties']['summary'] ?? [];
                $duration = $summary['duration'] ?? null;
                $distance = $summary['distance'] ?? null;

                $candidates[] = [
                    'library' => $lib,
                    'duration' => $duration,
                    'distance' => $distance,
                    'direct_miles' => round($directMiles, 2),
                    'geojson' => $dirRes['data'],
                    'route_found' => true
                ];
            } else {
                $errCode = $dirRes['code'];
                $errMsg = $dirRes['error'] ?? 'Directions API request failed';

                // If error is 429 or auth, report fallback flag
                if ($errCode === 429 || $errCode === 401 || $errCode === 403) {
                    echo json_encode([
                        'success' => false,
                        'fallback' => true,
                        'code' => $errCode,
                        'error' => "ORS Directions API error: $errMsg",
                        'strategy' => 'direct_failed'
                    ]);
                    exit(0);
                }

                $candidates[] = [
                    'library' => $lib,
                    'duration' => null,
                    'distance' => null,
                    'direct_miles' => round($directMiles, 2),
                    'geojson' => null,
                    'route_found' => false
                ];
            }
        }

        if (!$anyRouteFound) {
            echo json_encode([
                'success' => false,
                'fallback' => true,
                'error' => 'ORS Directions API returned no routes.',
                'strategy' => 'direct_failed'
            ]);
            exit(0);
        }

        // Sort candidates by duration ascending
        usort($candidates, function ($a, $b) {
            if ($a['duration'] !== null && $b['duration'] !== null) {
                return $a['duration'] <=> $b['duration'];
            }
            if ($a['duration'] !== null) return -1;
            if ($b['duration'] !== null) return 1;
            return $a['direct_miles'] <=> $b['direct_miles'];
        });

        // Add rank
        foreach ($candidates as $idx => &$item) {
            $item['rank'] = $idx + 1;
        }
        unset($item);

        echo json_encode([
            'success' => true,
            'strategy' => 'direct_all',
            'top_libraries' => $candidates,
            'other_libraries' => []
        ]);
        exit(0);
    }
} catch (Throwable $e) {
    http_response_code(500);
    echo json_encode([
        'success' => false,
        'fallback' => true,
        'error' => 'Server error: ' . $e->getMessage()
    ]);
    exit(0);
}
