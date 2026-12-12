package workflow

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
	"golang.org/x/text/language"
	"golang.org/x/text/message"

	"flowforge/services/engine/internal/expr"
)

// Limits are operator-configurable graph limits.
type Limits struct {
	MaxNodes int
	MaxEdges int
}

// DefaultLimits mirror the TypeScript DEFAULT_LIMITS.
var DefaultLimits = Limits{MaxNodes: 100, MaxEdges: 200}

// Issue is a single validation error with a stable code.
type Issue struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	NodeID  string `json:"nodeId,omitempty"`
	EdgeID  string `json:"edgeId,omitempty"`
	Path    string `json:"path,omitempty"`
}

// Result is the outcome of validation.
type Result struct {
	Valid  bool    `json:"valid"`
	Errors []Issue `json:"errors"`
}

// Codes returns the distinct error codes.
func (r Result) Codes() []string {
	seen := map[string]bool{}
	var out []string
	for _, e := range r.Errors {
		if !seen[e.Code] {
			seen[e.Code] = true
			out = append(out, e.Code)
		}
	}
	return out
}

var emailPattern = regexp.MustCompile(`^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$`)

// expressionFields lists config fields that hold value expressions (mirrors EXPRESSION_FIELDS).
var expressionFields = map[string][]string{
	"http_request":       {"url", "headers", "query", "body"},
	"transform":          {"output"},
	"log":                {"message", "fields"},
	"email_notification": {"to", "subject", "text"},
}

type validator struct {
	limits Limits
	errs   []Issue
}

func (v *validator) add(code, msg string, mod ...func(*Issue)) {
	is := Issue{Code: code, Message: msg}
	for _, m := range mod {
		m(&is)
	}
	v.errs = append(v.errs, is)
}

func withNode(id string) func(*Issue) { return func(i *Issue) { i.NodeID = id } }
func withEdge(id string) func(*Issue) { return func(i *Issue) { i.EdgeID = id } }
func withPath(p string) func(*Issue)  { return func(i *Issue) { i.Path = p } }

// schemaMessage renders JSON Schema failures deterministically. The library formats some kinds
// (e.g. "additional properties 'a', 'b'") from Go map iteration, so its Error() text varies
// between calls; messages are persisted and compared, so leaves are collected, property lists
// sorted, and the result sorted and de-duplicated.
func schemaMessage(err error) string {
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		return err.Error()
	}
	printer := message.NewPrinter(language.English)
	var parts []string
	var walk func(e *jsonschema.ValidationError)
	walk = func(e *jsonschema.ValidationError) {
		if len(e.Causes) > 0 {
			for _, c := range e.Causes {
				walk(c)
			}
			return
		}
		if ap, ok := e.ErrorKind.(*kind.AdditionalProperties); ok {
			slices.Sort(ap.Properties)
		}
		parts = append(parts, fmt.Sprintf("at '/%s': %s", strings.Join(e.InstanceLocation, "/"), e.ErrorKind.LocalizedString(printer)))
	}
	walk(ve)
	slices.Sort(parts)
	msg := strings.Join(slices.Compact(parts), "; ")
	if len(msg) > 500 {
		msg = msg[:500]
	}
	return msg
}

// Validate checks a decoded definition document. Rules and their ordering intentionally match
// packages/workflow-schema/src/validate.ts so both produce the same codes for every fixture.
func Validate(doc any, limits Limits) Result {
	s, err := loadSchemas()
	if err != nil {
		return Result{Errors: []Issue{{Code: "SCHEMA_VIOLATION", Message: "schema unavailable: " + err.Error()}}}
	}
	v := &validator{limits: limits}
	if err := s.workflow.Validate(doc); err != nil {
		v.add("SCHEMA_VIOLATION", "Workflow definition is malformed: "+schemaMessage(err))
		return Result{Valid: false, Errors: v.errs}
	}
	root := doc.(map[string]any)
	rawNodes := root["nodes"].([]any)
	rawEdges := root["edges"].([]any)
	var settings map[string]any
	if s, ok := root["settings"].(map[string]any); ok {
		settings = s
	}

	if len(rawNodes) > limits.MaxNodes {
		v.add("TOO_MANY_NODES", fmt.Sprintf("Workflow has %d nodes; the limit is %d.", len(rawNodes), limits.MaxNodes))
	}
	if len(rawEdges) > limits.MaxEdges {
		v.add("TOO_MANY_EDGES", fmt.Sprintf("Workflow has %d edges; the limit is %d.", len(rawEdges), limits.MaxEdges))
	}

	// ---- Nodes ----
	type entry struct {
		node  map[string]any
		index int
	}
	nodes := map[string]entry{}
	var nodeOrder []string
	defs := map[string]*NodeType{}
	for i, rn := range rawNodes {
		n := rn.(map[string]any)
		id := n["id"].(string)
		typ := n["type"].(string)
		ver := int(n["typeVersion"].(float64))
		path := fmt.Sprintf("/nodes/%d", i)
		if _, dup := nodes[id]; dup {
			v.add("DUPLICATE_NODE_ID", fmt.Sprintf("Node id %q is used more than once.", id), withNode(id), withPath(path))
			continue
		}
		nodes[id] = entry{node: n, index: i}
		nodeOrder = append(nodeOrder, id)
		if !IsKnownType(typ) {
			v.add("UNKNOWN_NODE_TYPE", fmt.Sprintf("Node type %q is not supported.", typ), withNode(id), withPath(path+"/type"))
			continue
		}
		def, ok := LookupNodeType(typ, ver)
		if !ok {
			v.add("UNSUPPORTED_NODE_VERSION", fmt.Sprintf("Version %d of %q is not supported.", ver, typ), withNode(id), withPath(path+"/typeVersion"))
			continue
		}
		defs[id] = def
		v.validateNodeConfig(s, n, def, path, settings)
	}

	var triggers []string
	for _, id := range nodeOrder {
		if d, ok := defs[id]; ok && d.IsTrigger() {
			triggers = append(triggers, id)
		}
	}
	anyTriggerType := false
	for _, id := range nodeOrder {
		if IsTriggerType(nodes[id].node["type"].(string)) {
			anyTriggerType = true
		}
	}
	if len(triggers) == 0 && !anyTriggerType {
		v.add("MISSING_TRIGGER", "A workflow needs exactly one trigger node.")
	} else if len(triggers) > 1 {
		v.add("MULTIPLE_TRIGGERS", "A workflow must have exactly one trigger; found "+strings.Join(triggers, ", ")+".")
	}

	// ---- Edges ----
	edgeIDs := map[string]bool{}
	edgeKeys := map[string]bool{}
	var graphEdges []GraphEdge
	for i, re := range rawEdges {
		e := re.(map[string]any)
		id, src, tgt := e["id"].(string), e["source"].(string), e["target"].(string)
		sh, th := e["sourceHandle"].(string), e["targetHandle"].(string)
		path := fmt.Sprintf("/edges/%d", i)
		if edgeIDs[id] {
			v.add("DUPLICATE_EDGE_ID", fmt.Sprintf("Edge id %q is used more than once.", id), withEdge(id), withPath(path))
			continue
		}
		edgeIDs[id] = true
		_, srcOK := nodes[src]
		_, tgtOK := nodes[tgt]
		if !srcOK || !tgtOK {
			missing := src
			if srcOK {
				missing = tgt
			}
			v.add("EDGE_UNKNOWN_NODE", fmt.Sprintf("Edge %q references unknown node %q.", id, missing), withEdge(id), withPath(path))
			continue
		}
		if src == tgt {
			v.add("SELF_LOOP", fmt.Sprintf("Edge %q connects node %q to itself.", id, src), withEdge(id), withPath(path))
			continue
		}
		sd, td := defs[src], defs[tgt]
		if td != nil && td.IsTrigger() {
			v.add("TRIGGER_HAS_INCOMING", fmt.Sprintf("Trigger %q cannot have incoming edges.", tgt), withEdge(id), withPath(path))
			continue
		}
		key := src + "\x00" + sh + "\x00" + tgt + "\x00" + th
		if edgeKeys[key] {
			v.add("DUPLICATE_EDGE", fmt.Sprintf("Edge %q duplicates another connection.", id), withEdge(id), withPath(path))
			continue
		}
		edgeKeys[key] = true
		if sd != nil && !contains(sd.SourceHandles, sh) {
			v.add("INVALID_SOURCE_HANDLE", fmt.Sprintf("%q has no output %q (expected %s).", src, sh, strings.Join(sd.SourceHandles, " or ")), withEdge(id), withPath(path+"/sourceHandle"))
		}
		if td != nil && !contains(td.TargetHandles, th) {
			v.add("INVALID_TARGET_HANDLE", fmt.Sprintf("%q has no input %q.", tgt, th), withEdge(id), withPath(path+"/targetHandle"))
		}
		graphEdges = append(graphEdges, GraphEdge{Source: src, Target: tgt})
	}

	// ---- Fan-in ----
	incoming := map[string]int{}
	for _, e := range graphEdges {
		incoming[e.Target]++
	}
	for _, id := range nodeOrder {
		d, ok := defs[id]
		if !ok {
			continue
		}
		count := incoming[id]
		if d.MultipleInputs {
			if count < 2 {
				v.add("MERGE_TOO_FEW_INPUTS", fmt.Sprintf("Merge node %q needs at least two incoming connections.", id), withNode(id))
			}
		} else if count > 1 {
			v.add("MULTIPLE_INCOMING", fmt.Sprintf("Node %q has %d incoming connections; use a Merge node to join branches.", id, count), withNode(id))
		}
	}

	// ---- Structure ----
	order := TopologicalSort(nodeOrder, graphEdges)
	if order == nil {
		v.add("CYCLE", "The workflow contains a cycle; workflows must be directed acyclic graphs.")
	}
	if len(triggers) == 1 {
		reachable := ReachableFrom(triggers[0], graphEdges)
		for _, id := range nodeOrder {
			if !reachable[id] {
				v.add("UNREACHABLE_NODE", fmt.Sprintf("Node %q is not connected to the trigger.", id), withNode(id))
			}
		}
	}

	// ---- Reference scoping ----
	if order != nil {
		ancestors := Ancestors(order, graphEdges)
		for i, rn := range rawNodes {
			n := rn.(map[string]any)
			id := n["id"].(string)
			if _, ok := defs[id]; !ok || nodes[id].index != i {
				continue
			}
			for _, ref := range collectReferences(n) {
				if ref.Ref.Root != expr.RootNodes {
					continue
				}
				target := ref.Ref.NodeID
				p := fmt.Sprintf("/nodes/%d/config%s", i, ref.Path)
				if _, ok := nodes[target]; !ok {
					v.add("INVALID_REFERENCE", fmt.Sprintf("Node %q references unknown node %q.", id, target), withNode(id), withPath(p))
				} else if !ancestors[id][target] {
					v.add("REFERENCE_NOT_ANCESTOR", fmt.Sprintf("Node %q references %q, which does not run before it on every path.", id, target), withNode(id), withPath(p))
				}
			}
		}
	}

	return Result{Valid: len(v.errs) == 0, Errors: v.errs}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

type exprValue struct {
	value any
	path  string
}

// expressionValues yields every expression-bearing value of a node with its config pointer.
func expressionValues(n map[string]any) []exprValue {
	var out []exprValue
	cfg, _ := n["config"].(map[string]any)
	typ, _ := n["type"].(string)
	if typ == "condition" {
		var walk func(c any, path string)
		walk = func(c any, path string) {
			m, ok := c.(map[string]any)
			if !ok {
				return
			}
			if all, ok := m["all"].([]any); ok {
				for i, x := range all {
					walk(x, fmt.Sprintf("%s/all/%d", path, i))
				}
			} else if anyList, ok := m["any"].([]any); ok {
				for i, x := range anyList {
					walk(x, fmt.Sprintf("%s/any/%d", path, i))
				}
			} else if not, ok := m["not"]; ok {
				walk(not, path+"/not")
			} else {
				out = append(out, exprValue{m["left"], path + "/left"})
				if r, ok := m["right"]; ok {
					out = append(out, exprValue{r, path + "/right"})
				}
			}
		}
		walk(cfg["condition"], "/condition")
		return out
	}
	for _, field := range expressionFields[typ] {
		val, ok := cfg[field]
		if !ok {
			continue
		}
		if list, isList := val.([]any); isList && (field == "headers" || field == "query") {
			for i, item := range list {
				m, _ := item.(map[string]any)
				out = append(out, exprValue{m["value"], fmt.Sprintf("/%s/%d/value", field, i)})
			}
			continue
		}
		out = append(out, exprValue{val, "/" + field})
	}
	return out
}

func collectReferences(n map[string]any) []expr.RefAt {
	var refs []expr.RefAt
	for _, ev := range expressionValues(n) {
		refs = append(refs, expr.Analyze(ev.value, ev.path).Refs...)
	}
	return refs
}

func (v *validator) validateNodeConfig(s *compiledSchemas, n map[string]any, def *NodeType, path string, settings map[string]any) {
	id := n["id"].(string)
	cfgSchema, ok := s.configs[fmt.Sprintf("%s_v%d", def.Type, def.TypeVersion)]
	if !ok {
		v.add("UNSUPPORTED_NODE_VERSION", fmt.Sprintf("No configuration schema for %s v%d.", def.Type, def.TypeVersion), withNode(id))
		return
	}
	cfg := n["config"].(map[string]any)
	if err := cfgSchema.Validate(cfg); err != nil {
		v.add("INVALID_NODE_CONFIG", fmt.Sprintf("%q configuration is invalid: %s", id, schemaMessage(err)), withNode(id), withPath(path+"/config"))
		return
	}

	if rp, ok := n["retryPolicy"].(map[string]any); ok {
		if !def.SupportsRetry {
			v.add("INVALID_RETRY_POLICY", fmt.Sprintf("%q nodes do not support retries.", def.Label), withNode(id), withPath(path+"/retryPolicy"))
		} else {
			initial, max := 1000.0, 30000.0
			if x, ok := rp["initialDelayMs"].(float64); ok {
				initial = x
			}
			if x, ok := rp["maxDelayMs"].(float64); ok {
				max = x
			}
			if initial > max {
				v.add("INVALID_RETRY_POLICY", fmt.Sprintf("initialDelayMs (%v) must not exceed maxDelayMs (%v).", initial, max), withNode(id), withPath(path+"/retryPolicy"))
			}
		}
	}
	if t, ok := n["timeoutMs"].(float64); ok {
		maxT := float64(def.MaxTimeoutMs)
		if maxT == 0 {
			maxT = 300000
		}
		if !def.SupportsTimeout {
			v.add("INVALID_TIMEOUT", fmt.Sprintf("%q nodes do not accept a timeout.", def.Label), withNode(id), withPath(path+"/timeoutMs"))
		} else if t < 1000 || t > maxT {
			v.add("INVALID_TIMEOUT", fmt.Sprintf("timeoutMs must be between 1000 and %v.", maxT), withNode(id), withPath(path+"/timeoutMs"))
		}
	}

	for _, ev := range expressionValues(n) {
		for _, issue := range expr.Analyze(ev.value, ev.path).Issues {
			v.add("INVALID_EXPRESSION", fmt.Sprintf("%q: %s", id, issue.Message), withNode(id), withPath(path+"/config"+issue.Path))
		}
	}

	configIssue := func(msg, sub string) {
		v.add("INVALID_NODE_CONFIG", fmt.Sprintf("%q: %s", id, msg), withNode(id), withPath(path+"/config"+sub))
	}
	switch def.Type {
	case "schedule_trigger":
		if msg := ValidateCron(fmt.Sprint(cfg["cron"])); msg != "" {
			v.add("INVALID_CRON", "Invalid cron expression: "+msg+".", withNode(id), withPath(path+"/config/cron"))
		}
		if tz := fmt.Sprint(cfg["timezone"]); !IsValidTimezone(tz) {
			v.add("INVALID_TIMEZONE", fmt.Sprintf("Unknown IANA timezone %q.", tz), withNode(id), withPath(path+"/config/timezone"))
		}
	case "http_request":
		if _, hasBody := cfg["body"]; hasBody && cfg["method"] == "GET" {
			configIssue("GET requests cannot have a body", "/body")
		}
		if _, hasPlacement := cfg["credentialPlacement"]; hasPlacement {
			if _, hasCred := cfg["credentialId"]; !hasCred {
				configIssue("credentialPlacement requires credentialId", "/credentialPlacement")
			}
		}
		if u := fmt.Sprint(cfg["url"]); !strings.Contains(u, "{{") && !isHTTPURL(u) {
			configIssue("url must be an absolute http(s) URL", "/url")
		}
	case "email_notification":
		for i, a := range cfg["to"].([]any) {
			addr, _ := a.(string)
			if !strings.Contains(addr, "{{") && !emailPattern.MatchString(addr) {
				configIssue(fmt.Sprintf("%q is not a valid email address", addr), fmt.Sprintf("/to/%d", i))
			}
		}
	case "condition":
		validateConditionOperands(cfg["condition"], "/condition", configIssue)
	case "delay":
		timeout := float64(DefaultWorkflowTimeoutMs)
		if t, ok := settings["timeoutMs"].(float64); ok {
			timeout = t
		}
		if d, _ := cfg["durationMs"].(float64); d >= timeout {
			v.add("INVALID_TIMEOUT", fmt.Sprintf("Delay of %v ms exceeds the workflow timeout of %v ms.", d, timeout), withNode(id), withPath(path+"/config/durationMs"))
		}
	}
}

func validateConditionOperands(c any, path string, issue func(msg, sub string)) {
	m, ok := c.(map[string]any)
	if !ok {
		return
	}
	if all, ok := m["all"].([]any); ok {
		for i, x := range all {
			validateConditionOperands(x, fmt.Sprintf("%s/all/%d", path, i), issue)
		}
		return
	}
	if anyList, ok := m["any"].([]any); ok {
		for i, x := range anyList {
			validateConditionOperands(x, fmt.Sprintf("%s/any/%d", path, i), issue)
		}
		return
	}
	if not, ok := m["not"]; ok {
		validateConditionOperands(not, path+"/not", issue)
		return
	}
	op, _ := m["op"].(string)
	unary := op == "exists" || op == "not_exists"
	_, hasRight := m["right"]
	if unary && hasRight {
		issue(fmt.Sprintf("operator %q does not take a right operand", op), path)
	}
	if !unary && !hasRight {
		issue(fmt.Sprintf("operator %q requires a right operand", op), path)
	}
}

func isHTTPURL(s string) bool {
	u, err := url.Parse(s)
	if err != nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != ""
}
