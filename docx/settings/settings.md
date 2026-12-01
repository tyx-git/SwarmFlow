~/.sf/.env ──loadDotenv()──► process.env
        (0600, 覆盖已有变量)

~/.sf/settings.json ──────────────────────┐
~/.sf/projects/<slug>/.sf/*.json ──┤ 低
{project}/.sf/settings.json ──────────────┘ 高
        │
        │ loadGlobalSettings / loadLocalSettings / mergeSettings
        │ + parseSettingsOverrides(-c)
        ▼
  sfSettings
        │
        ├─ settingsToConfigInputs()
        │     → providerEnvVars / providerModels / localProviders / mcpServers
        │
        ├─ resolveStartupModelSelection() → 选哪个 model 名
        │
        └─ Session.applySettings()
              thinking_level / context_budget_percent / disabled_skills / permission_mode
              （context_budget_percent 语义见 docx/context/compaction.md §1）

  new Config(inputs)
        │  _rawModels["provider:model"]
        │
        │ config.getModel(name)   （首次/缓存失效时）
        ▼
  _buildModel()
   解 api_key（env / oauth / managed）
   定 transport_protocol、baseUrl
   默认 temperature 0.7 / max_tokens 32000
        │
        ▼
  createProvider(modelConfig) → Agent → 发请求