package workflow

import (
	"encoding/json"
	"fmt"
	"sync"
)

// NodeType describes a supported node type version (schemadata/registry.v1.json).
type NodeType struct {
	Type             string   `json:"type"`
	TypeVersion      int      `json:"typeVersion"`
	Category         string   `json:"category"`
	Label            string   `json:"label"`
	SourceHandles    []string `json:"sourceHandles"`
	TargetHandles    []string `json:"targetHandles"`
	MultipleInputs   bool     `json:"multipleInputs"`
	SupportsRetry    bool     `json:"supportsRetry"`
	SupportsTimeout  bool     `json:"supportsTimeout"`
	DefaultTimeoutMs int64    `json:"defaultTimeoutMs"`
	MaxTimeoutMs     int64    `json:"maxTimeoutMs"`
	Executor         string   `json:"executor"`
}

// IsTrigger reports whether the node type starts workflows.
func (t *NodeType) IsTrigger() bool { return t.Category == "trigger" }

type registry struct {
	byKey map[string]*NodeType
	types map[string]bool
}

var (
	registryOnce sync.Once
	reg          *registry
	regErr       error
)

func loadRegistry() (*registry, error) {
	registryOnce.Do(func() {
		b, err := schemaFS.ReadFile("schemadata/registry.v1.json")
		if err != nil {
			regErr = err
			return
		}
		var doc struct {
			Nodes []NodeType `json:"nodes"`
		}
		if err := json.Unmarshal(b, &doc); err != nil {
			regErr = err
			return
		}
		r := &registry{byKey: map[string]*NodeType{}, types: map[string]bool{}}
		for i := range doc.Nodes {
			n := &doc.Nodes[i]
			r.byKey[fmt.Sprintf("%s@%d", n.Type, n.TypeVersion)] = n
			r.types[n.Type] = true
		}
		reg = r
	})
	return reg, regErr
}

func mustRegistry() *registry {
	r, err := loadRegistry()
	if err != nil {
		panic(fmt.Sprintf("embedded node registry is invalid: %v", err))
	}
	return r
}

// LookupNodeType returns the registry entry for a type version.
func LookupNodeType(typ string, version int) (*NodeType, bool) {
	t, ok := mustRegistry().byKey[fmt.Sprintf("%s@%d", typ, version)]
	return t, ok
}

// IsKnownType reports whether any version of the type exists.
func IsKnownType(typ string) bool { return mustRegistry().types[typ] }

// IsTriggerType reports whether the type (any version) is a trigger.
func IsTriggerType(typ string) bool {
	for _, t := range mustRegistry().byKey {
		if t.Type == typ && t.IsTrigger() {
			return true
		}
	}
	return false
}
