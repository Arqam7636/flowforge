// Package workflow is the engine's independent implementation of the workflow contract:
// definition types, the node registry, structural (JSON Schema) and semantic validation, cron
// and timezone rules. It must agree with packages/workflow-schema on tests/fixtures/workflows.
package workflow

//go:generate ../../scripts/sync-schema.sh

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed schemadata
var schemaFS embed.FS

const workflowSchemaID = "https://flowforge.invalid/schemas/workflow/v1/workflow.schema.json"

type compiledSchemas struct {
	workflow *jsonschema.Schema
	configs  map[string]*jsonschema.Schema // key: "<type>_v<version>"
	queue    *jsonschema.Schema
}

var (
	schemasOnce sync.Once
	schemas     *compiledSchemas
	schemasErr  error
)

func loadSchemas() (*compiledSchemas, error) {
	schemasOnce.Do(func() {
		c := jsonschema.NewCompiler()
		c.DefaultDraft(jsonschema.Draft2020)
		ids := map[string]string{}
		err := fs.WalkDir(schemaFS, "schemadata", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".schema.json") {
				return err
			}
			b, err := schemaFS.ReadFile(p)
			if err != nil {
				return err
			}
			doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
			if err != nil {
				return fmt.Errorf("%s: %w", p, err)
			}
			id, _ := doc.(map[string]any)["$id"].(string)
			if err := c.AddResource(id, doc); err != nil {
				return err
			}
			ids[path.Base(p)] = id
			return nil
		})
		if err != nil {
			schemasErr = err
			return
		}
		out := &compiledSchemas{configs: map[string]*jsonschema.Schema{}}
		for file, id := range ids {
			s, err := c.Compile(id)
			if err != nil {
				schemasErr = fmt.Errorf("compile %s: %w", file, err)
				return
			}
			switch {
			case id == workflowSchemaID:
				out.workflow = s
			case strings.HasPrefix(file, "queue-message"):
				out.queue = s
			case strings.HasPrefix(id, "https://flowforge.invalid/schemas/workflow/v1/nodes/"):
				key := strings.Replace(strings.TrimSuffix(file, ".schema.json"), ".", "_", 1)
				out.configs[key] = s
			}
		}
		schemas = out
	})
	return schemas, schemasErr
}

// ValidateQueueMessage validates a decoded queue message against queue-message.v1.schema.json.
func ValidateQueueMessage(doc any) error {
	s, err := loadSchemas()
	if err != nil {
		return err
	}
	return s.queue.Validate(doc)
}

// decodeJSON decodes JSON into generic values (float64 numbers) for schema validation.
func decodeJSON(b []byte) (any, error) {
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		return nil, err
	}
	return v, nil
}
