package apps

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"sync"

	"gt.plainskill.net/LibreLoom/Sol/internal/database"
)

const (
	// WellKnownPortMax is the highest well-known port (1-1023).
	// These are reserved for system services and should not be auto-allocated.
	WellKnownPortMax = 1023

	// MaxPort is the highest valid port number.
	MaxPort = 65535

	// MaxScanAttempts limits how many ports we try before giving up.
	MaxScanAttempts = 1000
)

// PortManager tracks allocated ports and provides automatic allocation.
// It derives used ports at startup from installed app metadata in the database.
type PortManager struct {
	mu         sync.RWMutex
	db         *database.DB
	catalog    *Catalog
	usedPorts  map[int]string // port -> instanceID
	serverPort int            // Sol's own port (protected)
	logger     *slog.Logger
}

// NewPortManager creates a new PortManager.
func NewPortManager(db *database.DB, catalog *Catalog, serverPort int) *PortManager {
	return &PortManager{
		db:         db,
		catalog:    catalog,
		usedPorts:  make(map[int]string),
		serverPort: serverPort,
		logger:     slog.Default().With("component", "port-manager"),
	}
}

// Init scans all installed apps and populates the used-ports set.
// Call this once at startup.
func (pm *PortManager) Init() error {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	pm.usedPorts = make(map[int]string)

	rows, err := pm.db.Query(`SELECT id, source, metadata, status, error FROM apps`)
	if err != nil {
		return fmt.Errorf("failed to query installed apps for port init: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var instanceID, appID, metadataJSON, status string
		var installError sql.NullString
		if err := rows.Scan(&instanceID, &appID, &metadataJSON, &status, &installError); err != nil {
			pm.logger.Warn("Failed to scan app row for port init", "error", err)
			continue
		}
		// Failed-install records retain an error message after handleInstallFailure
		// releases their ports. Other error rows can come from boot recovery,
		// where a failed ComposeUp may leave a partially running service; keep
		// those reservations to avoid reallocating a port that may still be bound.
		if status == string(StatusError) && installError.Valid && installError.String != "" {
			continue
		}

		ports := pm.extractPorts(appID, metadataJSON)
		for _, port := range ports {
			pm.usedPorts[port] = instanceID
		}
	}
	if err := rows.Err(); err != nil {
		// A truncated scan means ports look free when they are not, so the
		// next allocation would collide with a running app.
		return fmt.Errorf("failed to iterate installed apps for port init: %w", err)
	}

	pm.logger.Info("Port manager initialized", "allocated_ports", len(pm.usedPorts))
	return nil
}

// extractPorts reads port-type config values from an app's metadata JSON.
func (pm *PortManager) extractPorts(appID, metadataJSON string) []int {
	if metadataJSON == "" {
		return nil
	}

	var config map[string]interface{}
	if err := json.Unmarshal([]byte(metadataJSON), &config); err != nil {
		return nil
	}

	// Look up the app definition to find which config fields are port-type
	appDef, err := pm.catalog.GetApp(appID)
	if err != nil {
		// App no longer in catalog — also check deployment.ports as fallback
		return pm.extractPortsFromConfig(config)
	}

	var ports []int
	for _, field := range appDef.Configuration {
		if field.Type != "port" {
			continue
		}
		if v, ok := config[field.Name]; ok {
			if p := toInt(v); p > 0 {
				ports = append(ports, p)
			}
		}
	}

	// Also include deployment port mappings (these are the host ports in compose)
	for _, pm2 := range appDef.Deployment.Ports {
		if pm2.Host > 0 {
			ports = append(ports, pm2.Host)
		}
	}

	return ports
}

// extractPortsFromConfig is a fallback that checks for numeric values in port-like ranges.
func (pm *PortManager) extractPortsFromConfig(config map[string]interface{}) []int {
	var ports []int
	for _, v := range config {
		if p := toInt(v); p > WellKnownPortMax && p <= MaxPort {
			ports = append(ports, p)
		}
	}
	return ports
}

// GetUsedPorts returns a copy of the current port-to-instance mapping.
func (pm *PortManager) GetUsedPorts() map[int]string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()

	result := make(map[int]string, len(pm.usedPorts))
	for k, v := range pm.usedPorts {
		result[k] = v
	}
	return result
}

// IsAvailable checks if a port can be used for allocation.
// NOTE: This has a TOCTOU race window between check and actual allocation.
// Prefer Allocate() which atomically checks and reserves the port.
// It checks both the internal tracking and verifies the port is free at the OS level.
func (pm *PortManager) IsAvailable(port int) bool {
	pm.mu.RLock()
	defer pm.mu.RUnlock()

	if !pm.isAvailableLocked(port) {
		return false
	}

	return pm.isPortFreeAtOSLocked(port)
}

// IsAvailableForOwner allows a deployment mapping to reuse a port already
// reserved by the same install while still checking the OS and other owners.
func (pm *PortManager) IsAvailableForOwner(port int, instanceID string) bool {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	if owner, used := pm.usedPorts[port]; used && owner != instanceID {
		return false
	}
	if port <= 0 || port > MaxPort || port <= WellKnownPortMax || port == pm.serverPort {
		return false
	}
	return pm.isPortFreeAtOSLocked(port)
}

// ReserveIfAvailableForOwner atomically checks and claims an unreserved port,
// or accepts a reservation already held by this install. It also confirms the
// port is free at the OS level.
func (pm *PortManager) ReserveIfAvailableForOwner(port int, instanceID string) bool {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	if port <= 0 || port > MaxPort || port <= WellKnownPortMax || port == pm.serverPort {
		return false
	}
	if owner, used := pm.usedPorts[port]; used && owner != instanceID {
		return false
	}
	if !pm.isPortFreeAtOSLocked(port) {
		return false
	}
	pm.usedPorts[port] = instanceID
	return true
}

// IsPortFreeAtOS checks if a port is available at the OS level by attempting to bind to it.
func (pm *PortManager) IsPortFreeAtOS(port int) bool {
	pm.mu.RLock()
	defer pm.mu.RUnlock()

	return pm.isPortFreeAtOSLocked(port)
}

// isPortFreeAtOSLocked checks OS availability without acquiring the lock (caller must hold lock).
func (pm *PortManager) isPortFreeAtOSLocked(port int) bool {
	addr := fmt.Sprintf(":%d", port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		pm.logger.Debug("Port not available at OS level", "port", port, "error", err)
		return false
	}
	_ = listener.Close()
	packetConn, err := net.ListenPacket("udp", addr)
	if err != nil {
		pm.logger.Debug("Port not available at OS level", "port", port, "protocol", "udp", "error", err)
		return false
	}
	_ = packetConn.Close()
	return true
}

// isAvailableLocked checks availability without acquiring the lock (caller must hold lock).
func (pm *PortManager) isAvailableLocked(port int) bool {
	if port <= 0 || port > MaxPort {
		return false
	}
	if port <= WellKnownPortMax {
		return false
	}
	if port == pm.serverPort {
		return false
	}
	if _, used := pm.usedPorts[port]; used {
		return false
	}
	return true
}

const pendingMarker = "!pending"

// Allocate tries to assign the preferred port. If taken, scans upward to find
// the next available port. Returns the allocated port or an error if none found.
// It verifies port availability at both the internal tracking level and OS level.
func (pm *PortManager) Allocate(preferred int) (int, error) {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	// Try preferred first (checks both DB and OS level via isAvailableLocked)
	if pm.isAvailableLocked(preferred) && pm.isPortFreeAtOSLocked(preferred) {
		pm.usedPorts[preferred] = pendingMarker
		return preferred, nil
	}

	// Scan upward from preferred+1, wrapping at MaxPort
	port := preferred + 1
	if port > MaxPort {
		port = WellKnownPortMax + 1
	}
	start := port

	for attempt := 0; attempt < MaxScanAttempts; attempt++ {
		if pm.isAvailableLocked(port) && pm.isPortFreeAtOSLocked(port) {
			pm.usedPorts[port] = pendingMarker
			return port, nil
		}
		port++
		if port > MaxPort {
			port = WellKnownPortMax + 1
		}
		if port == start {
			break // wrapped around completely
		}
	}

	return 0, fmt.Errorf("no available ports (exhausted scan from %d)", preferred)
}

// Reserve marks a port as used by a specific instance.
// Use this after allocation to record ownership.
func (pm *PortManager) Reserve(port int, instanceID string) {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	pm.usedPorts[port] = instanceID
}

// ReserveIfAvailable atomically checks a requested port and records its owner.
// Unlike IsAvailable followed by Reserve, a competing install cannot claim the
// same port between the availability check and reservation.
func (pm *PortManager) ReserveIfAvailable(port int, instanceID string) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	if !pm.isAvailableLocked(port) || !pm.isPortFreeAtOSLocked(port) {
		return fmt.Errorf("port %d is already in use", port)
	}
	pm.usedPorts[port] = instanceID
	return nil
}

// Release removes a port from the used set.
func (pm *PortManager) Release(port int) {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	delete(pm.usedPorts, port)
}

// ReleaseIfOwned removes a reservation only if it still belongs to the
// specified install. This prevents cleanup from deleting a later owner's port.
func (pm *PortManager) ReleaseIfOwned(port int, instanceID string) bool {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	if owner, used := pm.usedPorts[port]; !used || owner != instanceID {
		return false
	}
	delete(pm.usedPorts, port)
	return true
}

// ReleaseAll removes all ports associated with an instance.
func (pm *PortManager) ReleaseAll(instanceID string) {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	for port, id := range pm.usedPorts {
		if id == instanceID {
			delete(pm.usedPorts, port)
		}
	}
}

// toInt converts various numeric types to int. Returns 0 on failure.
func toInt(v interface{}) int {
	switch val := v.(type) {
	case int:
		return val
	case int64:
		return int(val)
	case float64:
		return int(val)
	case float32:
		return int(val)
	case string:
		// best-effort
		var n int
		if _, err := fmt.Sscanf(val, "%d", &n); err == nil {
			return n
		}
	}
	return 0
}
