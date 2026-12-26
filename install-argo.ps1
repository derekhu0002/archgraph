#Requires -Version 5.1
param(
    [string]$ArgoRoot = "$env:USERPROFILE\.argo",
    [string]$SkillsRoot = "$env:USERPROFILE\.copilot\skills",
    [string]$PromptsRoot = "$env:APPDATA\Code\User\prompts",
    [string]$CursorSkillsRoot = "$env:USERPROFILE\.cursor\skills",
    [string]$CursorMcpPath = "$env:USERPROFILE\.cursor\mcp.json",
    [string]$CursorHooksPath = '',
    [string]$CursorMcpBridgesRoot = "$env:USERPROFILE\.cursor\mcp-bridges",
    [string]$OpenCodeSkillsRoot = "$env:USERPROFILE\.config\opencode\skills",
    [string]$OpenCodeAgentsPath = "$env:USERPROFILE\.config\opencode\AGENTS.md",
    [string]$OpenCodeConfigPath = "$env:USERPROFILE\.config\opencode\opencode.json",
    [string]$OpenCodeSystemConfigPath = $env:OPENCODE_SYSTEM_CONFIG_PATH,
    [string]$CopilotAgentsRoot = "$env:USERPROFILE\.copilot\agents",
    [string]$CursorAgentsRoot = "$env:USERPROFILE\.cursor\agents",
    [string]$CursorRulesRoot = "$env:USERPROFILE\.cursor\rules",
    [string]$OpenCodeAgentsRoot = "$env:USERPROFILE\.config\opencode\agents",
    [string]$PluginsRoot = "$env:USERPROFILE\.argo\plugins",
    [switch]$SkipEnv,
    [switch]$SkipDeps,
    [switch]$SkipOntologyEngine,
    [switch]$EnableOntologyValidation,
    [switch]$SkipMcp,
    [switch]$SkipCliShim,
    [switch]$SkipDsh,
    [string]$DshHome = "$env:USERPROFILE\.dsh",
    [string]$DshCwd = '',
    [string]$DshWorkspaces = '',
    [string]$OpenClawHome = "$env:USERPROFILE\.openclaw",
    [string]$OpenClawWorkspace = "$env:USERPROFILE\.openclaw\workspace",
    [string]$OpenClawRepoRoot = '',
    [switch]$SkipOpenClaw,
    [string]$DoubaoHome = "$env:USERPROFILE\Doubao",
    [string]$DoubaoWorkspace = "$env:LOCALAPPDATA\Doubao\User Data\Default\.doubao\agent_mode\workspace",
    [switch]$SkipDoubao,
    [string]$CodexHome = "$env:USERPROFILE\.codex",
    [string]$CodexRepoRoot = '',
    [switch]$SkipCodex,
    [string]$McpPath,
    [string]$GraphMcpUrl = 'https://argo.derekworkspacev5.com/mcp'
)

$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
$argoDir = Join-Path $repoRoot 'argo'
# On-demand process skills (layered rules): the always-loaded rule file keeps the
# red lines + routing table, these skills hold the full procedure per task family.
$processSkillNames = @('argo-graph-write', 'argo-memory-ops', 'argo-retrieval', 'argo-delegation', 'argo-federation')
# The system managed layer (/etc/opencode) is a Linux/WSL deployment concern.
# On Windows this is a hard off-switch: even an explicitly supplied
# -OpenCodeSystemConfigPath / OPENCODE_SYSTEM_CONFIG_PATH is ignored, so the
# Windows deploy stays byte-for-byte identical.
$isWindowsHost = ($env:OS -eq 'Windows_NT')

# OpenCode-only model-id remap. argo/agents/*.agent.md is a single source shared
# verbatim across Copilot / Cursor / OpenCode (and DSH presets), so the original
# model binding must stay untouched there. OpenCode has no Qwen provider
# configured, so 'alibaba-cn/qwen3.7-plus' cannot resolve; only the OpenCode

function Copy-Tree {
    param([string]$Source, [string]$Destination)
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    # On Linux/PowerShell a concurrent reader of the same source file can make
    # Copy-Item fail transiently with "being used by another process"; retry a
    # few times so parallel installs/verification harnesses are reliable.
    $lastError = $null
    for ($attempt = 1; $attempt -le 6; $attempt++) {
        try {
            Copy-Item -Recurse -Force -Path (Join-Path $Source '*') -Destination $Destination -ErrorAction Stop
            return
        } catch {
            $lastError = $_
            if ($attempt -lt 6) { Start-Sleep -Milliseconds (100 * $attempt) }
        }
    }
    throw $lastError
}

# CLI entry shims (non-interactive / remote execution).
# A control plane (Paperclip over SSH, WSL, CI) spawns agents with a PATH that
# does not contain the global npm bin directory, so a bare `argo-init` is not
# discoverable there. Deploy an additive, PATH-free entry instead:
#   <ArgoRoot>/bin/argo-init.js  -> runs the deployed scripts/argo-mcp-server.js
#   <ArgoRoot>/bin/argo-init     -> POSIX wrapper (non-Windows only)
# Additive and idempotent: it never touches PATH, never clobbers a file this
# installer did not write, and can be disabled with -SkipCliShim or
# ARGO_DEPLOY_CLI_SHIM=0.
function Write-CliShims {
    param([string]$ArgoRoot, [string]$RepoRoot)
    if ($SkipCliShim -or $env:ARGO_DEPLOY_CLI_SHIM -eq '0') {
        Write-Host '  argo\bin\argo-init (CLI entry shim) skipped'
        return
    }
    $cliSrc = Join-Path (Join-Path $RepoRoot 'bin') 'argo-init.js'
    if (-not (Test-Path -LiteralPath $cliSrc)) { return }
    $binDest = Join-Path $ArgoRoot 'bin'
    New-Item -ItemType Directory -Force -Path $binDest | Out-Null

    $cliDest = Join-Path $binDest 'argo-init.js'
    $refresh = $true
    if (Test-Path -LiteralPath $cliDest) {
        # Refresh only what this installer wrote; leave any other file untouched.
        $existing = Get-Content -LiteralPath $cliDest -Raw -ErrorAction SilentlyContinue
        $refresh = ($null -ne $existing) -and ($existing -match 'deterministic workspace initialization')
    }
    if ($refresh) { Copy-Item -Force -Path $cliSrc -Destination $cliDest }
    Write-Host "  argo\bin\argo-init.js -> $cliDest (PATH-free CLI entry)"

    if (-not $isWindowsHost) {
        $shimPath = Join-Path $binDest 'argo-init'
        if (-not (Test-Path -LiteralPath $shimPath)) {
            $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
            $nodeExe = if ($nodeCmd) { [string]$nodeCmd.Source } else { 'node' }
            $nodeExe = $nodeExe -replace '\\', '/'
            $shim = @(
                '#!/usr/bin/env sh',
                '# argo-deploy CLI shim (generated; safe to delete; never added to PATH).',
                '# Resolves the deployed toolchain without relying on the caller PATH.',
                ("NODE_BIN='" + $nodeExe + "'"),
                '[ -x "$NODE_BIN" ] || NODE_BIN=node',
                'exec "$NODE_BIN" "$(dirname "$0")/argo-init.js" "$@"',
                ''
            ) -join "`n"
            # BOM-less on purpose: a BOM would break the `#!` line.
            [System.IO.File]::WriteAllText($shimPath, $shim, (New-Object System.Text.UTF8Encoding($false)))
            try { & chmod 755 $shimPath 2>$null } catch { }
            Write-Host "  argo\bin\argo-init -> $shimPath (POSIX wrapper)"
        }
    }
}


function Copy-Agents {
    param(
        [string]$Source,
        [string]$Destination,
        [string]$Target
    )
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    $files = @(Get-ChildItem -Path (Join-Path $Source '*.agent.md') -ErrorAction SilentlyContinue)
    foreach ($file in $files) {
        if (-not $Target) {
            # Copilot: VS Code format, keep the .agent.md extension verbatim.
            Copy-Item -Force -Path $file.FullName -Destination (Join-Path $Destination $file.Name)
            continue
        }
        $targetName = ($file.BaseName -replace '\.agent$', '') + '.md'
        Convert-AgentFile -SourceFile $file.FullName -DestinationFile (Join-Path $Destination $targetName) -Target $Target
    }
}

function Convert-AgentFile {
    param(
        [string]$SourceFile,
        [string]$DestinationFile,
        [string]$Target
    )
    $content = Get-Content $SourceFile -Raw -Encoding UTF8
    $m = [regex]::Match($content, '(?s)^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$')
    if (-not $m.Success) {
        Copy-Item -Force -Path $SourceFile -Destination $DestinationFile
        return
    }
    $front = $m.Groups[1].Value
    $body = $m.Groups[2].Value

    $name = ''
    $desc = ''
    $model = ''
    $nm = [regex]::Match($front, '(?m)^name:\s*(.*)$')
    if ($nm.Success) { $name = $nm.Groups[1].Value.Trim().Trim('"').Trim("'") }
    $dm = [regex]::Match($front, '(?m)^description:\s*(.*)$')
    if ($dm.Success) { $desc = $dm.Groups[1].Value.Trim().Trim('"').Trim("'") }
    $mm = [regex]::Match($front, '(?m)^model:\s*(.*)$')
    if ($mm.Success) { $model = $mm.Groups[1].Value.Trim().Trim('"').Trim("'") }

    if ($Target -eq 'opencode') {
        # OpenCode markdown agent: description is required; mode: all keeps it
        # usable as primary and subagent. Keep model so each agent pins its
        # required model; drop VS Code-only fields (tools array, user-invocable,
        # argument-hint) which OpenCode rejects.
        $newFront = "---`r`n"
        if ($desc) { $newFront += "description: `"$($desc -replace '"','\"')`"`r`n" }
        if ($model) {
            $newFront += "model: `"$model`"`r`n"
        }
        $newFront += "mode: all`r`n---`r`n"
    } else {
        # Cursor markdown agent: name + description + model; drop VS Code-only fields.
        $newFront = "---`r`n"
        if ($name) { $newFront += "name: `"$name`"`r`n" }
        if ($desc) { $newFront += "description: `"$($desc -replace '"','\"')`"`r`n" }
        if ($model) { $newFront += "model: `"$model`"`r`n" }
        $newFront += "---`r`n"
    }

    $result = $newFront + "`r`n" + $body
    [System.IO.File]::WriteAllText($DestinationFile, $result, (New-Object System.Text.UTF8Encoding $false))
}

function Convert-RuleFile {
    param(
        [string]$SourceFile,
        [string]$DestinationFile
    )
    $content = Get-Content $SourceFile -Raw -Encoding UTF8
    $m = [regex]::Match($content, '(?s)^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$')
    if (-not $m.Success) {
        Copy-Item -Force -Path $SourceFile -Destination $DestinationFile
        return
    }
    $front = $m.Groups[1].Value
    $body = $m.Groups[2].Value

    $desc = ''
    $dm = [regex]::Match($front, '(?m)^description:\s*(.*)$')
    if ($dm.Success) { $desc = $dm.Groups[1].Value.Trim().Trim('"').Trim("'") }

    # Cursor .mdc rule: description + alwaysApply so it is injected into every
    # request. The rule body (WakeupGuideline + CoreRules + ...) is kept verbatim.
    $newFront = "---`r`n"
    if ($desc) { $newFront += "description: `"$($desc -replace '"','\"')`"`r`n" }
    $newFront += "alwaysApply: true`r`n---`r`n"

    $result = $newFront + "`r`n" + $body
    [System.IO.File]::WriteAllText($DestinationFile, $result, (New-Object System.Text.UTF8Encoding $false))
}

function Write-McpConfig {
    param(
        [string]$Path,
        [string]$ServersKey,
        $ServerConfig,
        [System.Collections.IDictionary]$ExtraServers = $null,
        [switch]$ThrowOnParseError
    )

    $root = [ordered]@{}
    if (Test-Path $Path) {
        try {
            $existing = Get-Content $Path -Raw | ConvertFrom-Json
            foreach ($p in $existing.PSObject.Properties) {
                $root[$p.Name] = $p.Value
            }
        } catch {
            # A hand-maintained managed config (e.g. JSONC with comments) must
            # never be silently replaced. When the caller asks for strictness,
            # surface the parse failure so it can warn and leave the file alone.
            if ($ThrowOnParseError) {
                throw "existing config is not plain JSON: $($_.Exception.Message)"
            }
            # Ignore an unparseable existing file and start fresh.
        }
    }

    $servers = [ordered]@{}
    if ($root.Contains($ServersKey)) {
        $serversValue = $root[$ServersKey]
        if ($null -ne $serversValue) {
            foreach ($p in $serversValue.PSObject.Properties) {
                $servers[$p.Name] = $p.Value
            }
        }
    }
    $servers['argo'] = $ServerConfig
    if ($null -ne $ExtraServers) {
        foreach ($name in $ExtraServers.Keys) {
            $servers[$name] = $ExtraServers[$name]
        }
    }
    $root[$ServersKey] = $servers

    New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
    $json = $root | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($Path, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Write-CursorWorkspaceHook {
    # Merge the ARGO Cursor `preToolUse` workspace broker hook into Cursor's user
    # `hooks.json` without losing unrelated user hook events or entries.
    param(
        [string]$Path,
        [string]$HookScriptPath
    )

    $root = [ordered]@{}
    if (Test-Path -LiteralPath $Path) {
        try {
            $existing = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $existing) {
                foreach ($p in $existing.PSObject.Properties) {
                    $root[$p.Name] = $p.Value
                }
            }
        } catch {
            Write-Warning "Could not update Cursor hooks config at ${Path}: existing file is not plain JSON ($($_.Exception.Message)). Leaving it untouched."
            return
        }
    }

    if (-not $root.Contains('version') -or -not ($root['version'] -is [int]) -or $root['version'] -lt 1) {
        $root['version'] = 1
    }

    $hooks = [ordered]@{}
    if ($root.Contains('hooks') -and $null -ne $root['hooks']) {
        foreach ($hp in $root['hooks'].PSObject.Properties) {
            if ($hp.Value -is [System.Array]) {
                $hooks[$hp.Name] = [object[]]@($hp.Value)
            } else {
                $hooks[$hp.Name] = $hp.Value
            }
        }
    }

    $canonicalEntry = [ordered]@{
        command    = "node `"$HookScriptPath`""
        matcher    = '^MCP:'
        failClosed = $true
    }

    $mergedPreToolUse = @()
    $replaced = $false
    if ($hooks.Contains('preToolUse') -and $null -ne $hooks['preToolUse']) {
        foreach ($entry in @($hooks['preToolUse'])) {
            $cmd = if ($null -ne $entry -and $entry.PSObject.Properties['command']) { [string]$entry.command } else { '' }
            if ($cmd -match 'cursor-argo-workspace-hook\.js') {
                if (-not $replaced) {
                    $mergedPreToolUse += $canonicalEntry
                    $replaced = $true
                }
            } else {
                $mergedPreToolUse += $entry
            }
        }
    }
    if (-not $replaced) {
        $mergedPreToolUse += $canonicalEntry
    }
    $hooks['preToolUse'] = [object[]]@($mergedPreToolUse)
    $root['hooks'] = $hooks

    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    $json = $root | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($Path, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Remove-AgentsRuleBlock {
    # Remove the ArchGraph rule block from an AGENTS.md while preserving any
    # content the user authored around it. Used when the whole rule is deployed
    # to the system managed layer: OpenCode concatenates the global AGENTS.md
    # with config.instructions, so keeping both copies would inject the rule
    # twice and waste context.
    param([string]$AgentsPath)

    if (-not (Test-Path $AgentsPath)) { return }
    $existing = Get-Content $AgentsPath -Raw -Encoding UTF8
    $marker = 'ArchGraph ARGO Workflow Rules'
    $markerIdx = $existing.IndexOf($marker)
    if ($markerIdx -lt 0) { return }

    $startIdx = $existing.LastIndexOf('---', $markerIdx)
    if ($startIdx -lt 0) { $startIdx = 0 }
    $endIdx = Get-ArchGraphRuleBlockEndIndex -Text $existing -From $markerIdx
    if ($endIdx -lt 0) { return }
    $endLen = Get-ArchGraphRuleBlockEndTagLength -Text $existing -Index $endIdx

    $before = $existing.Substring(0, $startIdx).TrimEnd()
    $after = $existing.Substring($endIdx + $endLen).TrimStart()
    $combined = $before
    if ($combined.Length -gt 0 -and $after.Length -gt 0) { $combined += "`n`n" }
    $combined += $after

    if ([string]::IsNullOrWhiteSpace($combined)) {
        Remove-Item -Force -LiteralPath $AgentsPath
    } else {
        [System.IO.File]::WriteAllText($AgentsPath, $combined, (New-Object System.Text.UTF8Encoding $false))
    }
}

function Add-ConfigListEntry {
    # Append Value to a JSON list unless it is already present (idempotent).
    param($List, [string]$Value)
    $items = @()
    if ($null -ne $List) { $items = @($List) }
    if (-not ($items -contains $Value)) { $items += $Value }
    return ,$items
}

function Write-OpenCodeSystemConfig {
    # Deploy the WHOLE framework configuration into the OpenCode system managed
    # directory (the JSON's own directory), not just the MCP block:
    #   <dir>/opencode.json  -> mcp.argo + mcp.graph-mcp, instructions, skills, plugin
    #   <dir>/AGENTS.md      -> the ArchGraph rule (managed instruction file)
    #   <dir>/skills/<name>  -> the OpenCode skills (argo-init, ea-human-reconcile,
    #                           ontology-authoring, agent-search-diagnosis)
    # The managed layer always merges on top of the user layer, so an agent
    # launched by an external control plane keeps the framework even when
    # ~/.config/opencode is missing or unusable. Plugin specs deliberately point
    # at the SAME files as the user-level config so both layers de-duplicate
    # into a single load. Opt-in: callers pass an empty path to skip entirely.
    param(
        [string]$ConfigPath,
        [string]$SkillsRoot,
        [string]$PluginsRoot,
        [string]$RulePath,
        [string]$ArgoServer,
        [string]$GraphMcpUrl,
        [string]$RemoveRuleFromAgentsPath,
        [switch]$SkipMcp
    )

    $dir = Split-Path -Parent $ConfigPath
    New-Item -ItemType Directory -Force -Path $dir | Out-Null

    # 1) Rules -> <dir>/AGENTS.md (registered as a managed instruction file).
    # The user-level ArchGraph block is removed afterwards: OpenCode concatenates
    # the global AGENTS.md with config.instructions, so two copies would burn
    # context twice. Exactly one rule source remains (the system managed layer).
    $agentsPath = Join-Path $dir 'AGENTS.md'
    Add-AgentsRule -AgentsPath $agentsPath -RulePath $RulePath
    if ($RemoveRuleFromAgentsPath) {
        Remove-AgentsRuleBlock -AgentsPath $RemoveRuleFromAgentsPath
    }

    # 2) Skills -> <dir>/skills (OpenCode discovers extra roots from config.skills).
    $sourceSkillsRoot = Join-Path (Join-Path $PSScriptRoot 'argo') 'skills'
    foreach ($skillName in (@('argo-init', 'ea-human-reconcile', 'ontology-authoring', 'agent-search-diagnosis') + $processSkillNames)) {
        $source = Join-Path $sourceSkillsRoot $skillName
        if (Test-Path $source) {
            Copy-Tree -Source $source -Destination (Join-Path $SkillsRoot $skillName)
        }
    }

    # 3) MCP -> identical registration to the user-level config.
    if (-not $SkipMcp) {
        Write-McpConfig -Path $ConfigPath -ServersKey 'mcp' -ServerConfig ([ordered]@{
            type    = 'local'
            command = @('node', $ArgoServer)
            enabled = $true
        }) -ExtraServers ([ordered]@{ 'graph-mcp' = [ordered]@{
            type    = 'remote'
            url     = $GraphMcpUrl
            enabled = $true
        } }) -ThrowOnParseError
    }

    # 4) Instructions / skills / plugins -> managed JSON (highest-priority layer).
    $root = [ordered]@{}
    if (Test-Path $ConfigPath) {
        try {
            $existing = Get-Content $ConfigPath -Raw | ConvertFrom-Json
            foreach ($p in $existing.PSObject.Properties) { $root[$p.Name] = $p.Value }
        } catch {
            throw "existing config is not plain JSON: $($_.Exception.Message)"
        }
    }
    if (-not $root.Contains('$schema')) { $root['$schema'] = 'https://opencode.ai/config.json' }

    $root['instructions'] = Add-ConfigListEntry $root['instructions'] ($agentsPath.Replace('\', '/'))

    $skillsEntry = $SkillsRoot.Replace('\', '/')
    $skillsValue = if ($root.Contains('skills')) { $root['skills'] } else { $null }
    if ($null -eq $skillsValue) {
        $root['skills'] = @($skillsEntry)
    } elseif ($skillsValue -is [System.Array] -or $skillsValue -is [string]) {
        $root['skills'] = Add-ConfigListEntry $skillsValue $skillsEntry
    } else {
        # Object form ({ paths, urls }): merge into paths, keep urls and any
        # other keys the host already had.
        $paths = @()
        if ($skillsValue.PSObject.Properties.Name -contains 'paths' -and $null -ne $skillsValue.paths) {
            $paths = @($skillsValue.paths)
        }
        $merged = [ordered]@{}
        foreach ($p in $skillsValue.PSObject.Properties) { $merged[$p.Name] = $p.Value }
        $merged['paths'] = Add-ConfigListEntry $paths $skillsEntry
        $root['skills'] = $merged
    }

    foreach ($pluginFile in @('argo-wakeup.js', 'argo-cost-collector.js')) {
        $pluginPath = Join-Path $PluginsRoot $pluginFile
        if (Test-Path $pluginPath) {
            $url = 'file:///' + (($pluginPath -replace '\\', '/').TrimStart('/'))
            $root['plugin'] = Add-ConfigListEntry $root['plugin'] $url
        }
    }

    $json = $root | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($ConfigPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Register-OpenCodePlugin {
    param(
        [string]$ConfigPath,
        [string]$PluginFilePath
    )

    $root = [ordered]@{}
    if (Test-Path $ConfigPath) {
        try {
            $existing = Get-Content $ConfigPath -Raw | ConvertFrom-Json
            foreach ($p in $existing.PSObject.Properties) {
                $root[$p.Name] = $p.Value
            }
        } catch {
            # Ignore an unparseable existing file and start fresh.
        }
    }

    $url = 'file:///' + (($PluginFilePath -replace '\\', '/').TrimStart('/'))
    $plugins = @()
    if ($root.Contains('plugin') -and $null -ne $root['plugin']) {
        $plugins = @($root['plugin'])
    }
    if ($plugins -notcontains $url) {
        $plugins += $url
    }
    $root['plugin'] = $plugins

    New-Item -ItemType Directory -Force -Path (Split-Path $ConfigPath) | Out-Null
    $json = $root | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($ConfigPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Get-ArchGraphRuleBlockEndIndex {
    # Locate the end of a previously merged ArchGraph rule block. The rule's
    # final section tag changed over versions: earlier rules ended with
    # </ToolsGuideline>, the current layout ends with </Attention> and places
    # <ToolsGuideline> earlier. Pick whichever final tag occurs LAST at/after
    # the block marker, so the merge stays correct across rule reorderings and
    # also repairs a previously duplicated tail.
    param([string]$Text, [int]$From)
    $idx = -1
    foreach ($tag in @('</ToolsGuideline>', '</Attention>')) {
        $i = $Text.LastIndexOf($tag)
        if ($i -ge $From -and $i -gt $idx) { $idx = $i }
    }
    return $idx
}

function Get-ArchGraphRuleBlockEndTagLength {
    param([string]$Text, [int]$Index)
    if ($Index -lt 0) { return 0 }
    if ($Text.Substring($Index).StartsWith('</ToolsGuideline>')) { return '</ToolsGuideline>'.Length }
    if ($Text.Substring($Index).StartsWith('</Attention>')) { return '</Attention>'.Length }
    return 0
}

function Add-AgentsRule {
    param(
        [string]$AgentsPath,
        [string]$RulePath
    )

    New-Item -ItemType Directory -Force -Path (Split-Path $AgentsPath) | Out-Null
    $ruleContent = Get-Content $RulePath -Raw -Encoding UTF8
    $marker = 'ArchGraph ARGO Workflow Rules'

    if (Test-Path $AgentsPath) {
        $existing = Get-Content $AgentsPath -Raw -Encoding UTF8
        if ($existing -like "*$marker*") {
            # An existing ArchGraph rules block is present. Replace it with the
            # current rule content while preserving any unrelated content that
            # surrounds it (e.g. user-authored OpenCode instructions).
            $markerIdx = $existing.IndexOf($marker)
            if ($markerIdx -lt 0) { $markerIdx = 0 }
            $startIdx = $existing.LastIndexOf('---', $markerIdx)
            if ($startIdx -lt 0) { $startIdx = 0 }
            $endIdx = Get-ArchGraphRuleBlockEndIndex -Text $existing -From $markerIdx

            $before = $existing.Substring(0, $startIdx).TrimEnd()
            if ($endIdx -lt 0) {
                $combined = $ruleContent
            } else {
                $endLen = Get-ArchGraphRuleBlockEndTagLength -Text $existing -Index $endIdx
                $after = $existing.Substring($endIdx + $endLen)
                $combined = $before
                if ($combined.Length -gt 0) { $combined += "`n`n" }
                $combined += $ruleContent
                if ($after.Length -gt 0) { $combined += $after }
            }
            [System.IO.File]::WriteAllText($AgentsPath, $combined, (New-Object System.Text.UTF8Encoding $false))
            return
        }
        $combined = $existing.TrimEnd() + "`n`n" + $ruleContent
        [System.IO.File]::WriteAllText($AgentsPath, $combined, (New-Object System.Text.UTF8Encoding $false))
    } else {
        [System.IO.File]::WriteAllText($AgentsPath, $ruleContent, (New-Object System.Text.UTF8Encoding $false))
    }
}

# ---- DeepSeek Harness (dsh) conversion helpers ----
# The ArchGraph repository keeps ONE source file per artifact (rule / skill /
# mcp / plugin / agent). The targets below convert that single source into the
# DeepSeek Harness shape at deploy time, exactly like Convert-AgentFile and
# Convert-RuleFile do for Cursor / OpenCode.

function Get-MarkdownBody {
    # Strip a leading YAML frontmatter block (--- ... ---) from markdown text.
    # DeepSeek Harness injects AGENTS.md-style instruction files verbatim, so
    # the frontmatter must not reach the model prompt.
    param([string]$Content)
    $m = [regex]::Match($Content, '(?s)^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$')
    if (-not $m.Success) { return $Content }
    return $m.Groups[2].Value
}

function Write-ArchGraphRuleBlock {
    # Merge the frontmatter-stripped ArchGraph rule into a target AGENTS.md
    # file (DSH home or OpenClaw workspace), replacing the previous ArchGraph
    # block while preserving surrounding user content. The rule body is
    # injected verbatim - no adapter prose - so the working prompt stays
    # identical to the Copilot / Cursor / OpenCode rules.
    param(
        [string]$DestPath,
        [string]$RuleText,
        [string]$Label
    )
    $ruleContent = Get-MarkdownBody -Content $RuleText
    $marker = '<WakeupGuideline>'
    New-Item -ItemType Directory -Force -Path (Split-Path $DestPath) | Out-Null
    if (Test-Path $DestPath) {
        $existing = Get-Content $DestPath -Raw -Encoding UTF8
        if ($existing -like "*$marker*") {
            $startIdx = $existing.IndexOf($marker)
            if ($startIdx -lt 0) { $startIdx = 0 }
            $endIdx = Get-ArchGraphRuleBlockEndIndex -Text $existing -From $startIdx
            $before = $existing.Substring(0, $startIdx).TrimEnd()
            $after = ''
            if ($endIdx -ge 0) {
                $endLen = Get-ArchGraphRuleBlockEndTagLength -Text $existing -Index $endIdx
                $after = $existing.Substring($endIdx + $endLen).TrimStart()
            }
            $combined = $before
            if ($combined.Length -gt 0) { $combined += "`n`n" }
            $combined += $ruleContent
            if ($after.Length -gt 0) { $combined += "`n`n" + $after }
            [System.IO.File]::WriteAllText($DestPath, $combined, (New-Object System.Text.UTF8Encoding $false))
        } else {
            $combined = $existing.TrimEnd() + "`n`n" + $ruleContent
            [System.IO.File]::WriteAllText($DestPath, $combined, (New-Object System.Text.UTF8Encoding $false))
        }
    } else {
        [System.IO.File]::WriteAllText($DestPath, $ruleContent, (New-Object System.Text.UTF8Encoding $false))
    }
    Write-Host "  $Label installed -> $DestPath"
}

function Write-DshAgentRule {
    # Merge the frontmatter-stripped ArchGraph rule into ~/.dsh/AGENTS.md
    # (DeepSeek Harness user-global rule), replacing the previous ArchGraph
    # block while preserving surrounding user content.
    param(
        [string]$DshHome,
        [string]$RuleText
    )
    Write-ArchGraphRuleBlock -DestPath (Join-Path $DshHome 'AGENTS.md') -RuleText $RuleText -Label 'DSH rule'
}

function Write-OpenClawAgentRule {
    # Deploy the ArchGraph rules into the OpenClaw agent workspace AGENTS.md.
    # OpenClaw injects AGENTS.md into Project Context on every session (the
    # same mechanism as the DSH / OpenCode AGENTS.md rules), so the
    # UNCONDITIONAL STARTUP GATE is always active for OpenClaw agents.
    param(
        [string]$OpenClawWorkspace,
        [string]$RuleText
    )
    Write-ArchGraphRuleBlock -DestPath (Join-Path $OpenClawWorkspace 'AGENTS.md') -RuleText $RuleText -Label 'OpenClaw rule'
}

function Convert-SkillFile {
    # Normalize an ArchGraph SKILL.md for the Doubao (desktop agent mode) skill
    # system. Doubao follows the Anthropic Agent Skills spec: the YAML
    # frontmatter may contain ONLY `name` and `description` (see the built-in
    # skill-creator-for-work skill); any other field is rejected. The ArchGraph
    # skills additionally carry VS Code / OpenCode-only fields (argument-hint,
    # disable-model-invocation), so strip the frontmatter down to name +
    # description while keeping the body verbatim and the values byte-intact.
    param(
        [string]$SourceFile,
        [string]$DestinationFile
    )
    $content = Get-Content $SourceFile -Raw -Encoding UTF8
    $m = [regex]::Match($content, '(?s)^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$')
    if (-not $m.Success) {
        Copy-Item -Force -Path $SourceFile -Destination $DestinationFile
        return
    }
    $front = $m.Groups[1].Value
    $body = $m.Groups[2].Value

    $name = ''
    $desc = ''
    $nm = [regex]::Match($front, '(?m)^name:\s*(.*)$')
    if ($nm.Success) { $name = $nm.Groups[1].Value.Trim().Trim('"').Trim("'") }
    # Keep the description value verbatim (including any surrounding quotes) so
    # non-ASCII and internal punctuation survive the round-trip byte-for-byte.
    $dm = [regex]::Match($front, '(?m)^description:\s*(.*)$')
    if ($dm.Success) { $desc = $dm.Groups[1].Value.Trim() }

    $newFront = "---`r`n"
    if ($name) { $newFront += "name: $name`r`n" }
    if ($desc) { $newFront += "description: $desc`r`n" }
    $newFront += "---`r`n"

    $result = $newFront + "`r`n" + $body
    [System.IO.File]::WriteAllText($DestinationFile, $result, (New-Object System.Text.UTF8Encoding $false))
}

function Copy-DoubaoSkills {
    # Deploy the ArchGraph skills into a Doubao skill root. Doubao adopts the
    # Anthropic Agent Skills layout: one folder per skill containing SKILL.md
    # (plus optional scripts/references/assets). The metadata (name +
    # description) is always in context; the body loads only when the skill
    # triggers. SKILL.md is normalized via Convert-SkillFile; any bundled
    # resources are copied verbatim so the skill folder is self-contained.
    param(
        [string]$Root,
        [string]$SourceSkillsRoot,
        [string[]]$SkillNames,
        [string]$Label
    )
    foreach ($skill in $SkillNames) {
        $src = Join-Path $SourceSkillsRoot $skill
        if (-not (Test-Path (Join-Path $src 'SKILL.md'))) { continue }
        $destDir = Join-Path $Root $skill
        New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        Copy-Item -Recurse -Force -Path (Join-Path $src '*') -Destination $destDir
        Convert-SkillFile -SourceFile (Join-Path $src 'SKILL.md') -DestinationFile (Join-Path $destDir 'SKILL.md')
    }
    Write-Host "  argo skills -> $Root ($Label)"
}

function Convert-RuleToSkill {
    # Package the single-source ARGO rule file (argo/rules/archgraph.instructions.md)
    # as a Doubao entry skill. Doubao keeps ONLY a skill's name + description in
    # context permanently (the body loads when the skill triggers) and it
    # forbids angle brackets in the description. So the frontmatter carries a
    # mandatory trigger description (the STEP 0 gate + the "load before any
    # intent-graph read/write" mandate) and the body is the rule text verbatim
    # (frontmatter stripped). This is the closest Doubao allows to an always-on
    # rule: Doubao has no system-prompt / AGENTS.md hook.
    param(
        [string]$RuleFile,
        [string]$DestinationFile
    )
    $rule = Get-Content $RuleFile -Raw -Encoding UTF8
    $body = Get-MarkdownBody -Content $rule
    $description = 'MANDATORY entry skill for the ARGO / ArchGraph intent graph. Whenever the workspace is an ArchGraph workspace (contains design/KG/SystemArchitecture.json) or the argo MCP tools (mcp__argo__*) are available, you MUST load this skill BEFORE reading, querying or writing the architecture graph. STEP 0 gate: identify your Business Actor through the argo MCP and restore your working memory first, then follow this skill for KG-first retrieval, the ARGO red lines, acceptance-test-first work, deduplicated and lossless graph writes, and commit tracing.'
    $front = "---`r`nname: archgraph-argo`r`ndescription: `"$description`"`r`n---`r`n"
    [System.IO.File]::WriteAllText($DestinationFile, ($front + "`r`n" + $body), (New-Object System.Text.UTF8Encoding $false))
}

function Write-DoubaoMcpRecipe {
    # Doubao's desktop agent mode registers MCP servers through its in-app UI
    # (自定义连接器: 传输类型 STDIO / 命令 / 参数 / 环境变量), NOT through a config
    # file, so the installer cannot auto-register. This writes the exact
    # connector values to a reference file and prints a copy-paste recipe.
    #
    # The argo server is a local stdio child with NO fixed workspace: Doubao's
    # MCP client (rmcp) supports the MCP `roots` handshake and passes a
    # `workingDirectory` when spawning a stdio connector, so argo follows the
    # workspace the user selected in Doubao - exactly like the OpenCode (roots)
    # and DeepSeek Harness (injected workspaceRoot) hosts. ARGO_REPO_ROOT is
    # therefore NOT pinned; it remains available as an optional override.
    # graph-mcp (remote Streamable HTTP) is exposed through the same stdio
    # bridge the Cursor deployment uses.
    param(
        [string]$RecipePath,
        [string]$ArgoServer,
        [string]$BridgePath,
        [string]$GraphMcpUrl
    )
    $argoServerSlash = ($ArgoServer -replace '\\', '/')
    $connectors = @(
        [ordered]@{
            serverName = 'argo'
            transport  = 'STDIO'
            command    = 'node'
            args       = @($argoServerSlash)
        }
    )
    if ($BridgePath) {
        $connectors += [ordered]@{
            serverName = 'graph-mcp'
            transport  = 'STDIO'
            command    = 'node'
            args       = @(($BridgePath -replace '\\', '/'))
            env        = [ordered]@{ GRAPH_MCP_URL = $GraphMcpUrl }
        }
    }
    $recipe = [ordered]@{
        host       = 'Doubao desktop (agent mode) - custom connector (自定义连接器), manual in-app registration'
        note       = 'Open Doubao agent mode -> MCP/connector settings -> add a custom connector -> enter the values below (transport 传输类型 = STDIO). Requires Node.js on PATH. Doubao custom connectors run only on the local machine.'
        workspace  = 'The argo connector has no fixed workspace: it follows the workspace selected in Doubao (MCP roots / connector workingDirectory), the same way OpenCode (roots) and DeepSeek Harness (injected workspaceRoot) do. To pin a fixed workspace instead, add env ARGO_REPO_ROOT=<absolute project path>.'
        connectors = $connectors
    }
    New-Item -ItemType Directory -Force -Path (Split-Path $RecipePath) | Out-Null
    [System.IO.File]::WriteAllText($RecipePath, ($recipe | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding $false))
    Write-Host "  Doubao MCP connector recipe -> $RecipePath"
    Write-Host '  Register once in the Doubao app (自定义连接器, 传输类型 STDIO):'
    Write-Host '    服务器名称: argo'
    Write-Host '    命令: node'
    Write-Host "    参数: $argoServerSlash"
    Write-Host '    (workspace: follows the workspace selected in Doubao)'
    if ($BridgePath) {
        Write-Host '    服务器名称: graph-mcp'
        Write-Host '    命令: node'
        Write-Host "    参数: $($BridgePath -replace '\\', '/')"
        Write-Host "    环境变量: GRAPH_MCP_URL=$GraphMcpUrl"
    }
}

function Write-OpenClawMcpConfig {
    # Register the argo MCP server under mcp.servers.argo in
    # ~/.openclaw/openclaw.json. OpenClaw is a fixed-workspace host: its
    # embedded MCP client does not advertise MCP roots, so the workspace is
    # pinned explicitly via env.ARGO_REPO_ROOT to the repository root this
    # installer runs from. Only a real ArchGraph workspace (one that contains
    # design/KG/SystemArchitecture.json) is pinned; when the installer runs
    # from a non-workspace location (e.g. the npm-global archgraph-argo package
    # dir via `argo-deploy`), an existing ARGO_REPO_ROOT is preserved instead
    # of being clobbered, and a missing one is left unpinned with a hint.
    # Existing config keys are preserved; a JSON5 (non strict JSON) config is
    # left untouched with a manual-registration hint.
    param(
        [string]$OpenClawHome,
        [string]$RepoRoot,
        [string]$ArgoServer,
        $GraphMcpServer
    )
    $configPath = Join-Path $OpenClawHome 'openclaw.json'
    $root = [ordered]@{}
    $existingArgoRoot = ''
    if (Test-Path $configPath) {
        try {
            $existing = Get-Content $configPath -Raw | ConvertFrom-Json
            foreach ($p in $existing.PSObject.Properties) {
                $root[$p.Name] = $p.Value
            }
            # Capture any previously pinned ARGO_REPO_ROOT so a non-workspace
            # refresh (e.g. npm-global argo-deploy) cannot clobber a correct pin.
            if ($null -ne $existing.mcp -and $null -ne $existing.mcp.servers `
                -and $null -ne $existing.mcp.servers.argo -and $null -ne $existing.mcp.servers.argo.env `
                -and $null -ne $existing.mcp.servers.argo.env.ARGO_REPO_ROOT) {
                $existingArgoRoot = [string]$existing.mcp.servers.argo.env.ARGO_REPO_ROOT
            }
        } catch {
            Write-Warning "  $configPath is not strict JSON (JSON5 with comments?); skipping argo MCP registration."
            Write-Warning "  Register manually: openclaw mcp add argo --command node --arg `"$ArgoServer`" --env ARGO_REPO_ROOT=$RepoRoot"
            return
        }
    }
    $repoIsWorkspace = Test-Path (Join-Path $RepoRoot 'design\KG\SystemArchitecture.json')
    # Only preserve an existing ARGO_REPO_ROOT that is itself a real ArchGraph
    # workspace. A stale value from a previous non-workspace install (e.g. the
    # npm-global archgraph-argo package dir) must NOT be preserved, otherwise
    # OpenClaw keeps resolving the wrong Neo4j database (basename-derived).
    $existingIsWorkspace = $false
    if ($existingArgoRoot) {
        $existingIsWorkspace = Test-Path (Join-Path $existingArgoRoot 'design\KG\SystemArchitecture.json')
    }
    $envBlock = [ordered]@{}
    if ($repoIsWorkspace) {
        $envBlock.ARGO_REPO_ROOT = $RepoRoot
    } elseif ($existingIsWorkspace) {
        $envBlock.ARGO_REPO_ROOT = $existingArgoRoot
        Write-Host "  $RepoRoot is not an ArchGraph workspace; preserving existing ARGO_REPO_ROOT=$existingArgoRoot"
    } else {
        if ($existingArgoRoot) {
            Write-Warning "  Cleared stale non-workspace ARGO_REPO_ROOT=$existingArgoRoot from the OpenClaw MCP config."
        }
        Write-Warning "  $RepoRoot is not an ArchGraph workspace; not pinning ARGO_REPO_ROOT for OpenClaw."
        Write-Warning "  Run install-argo.ps1 from the repository you want OpenClaw to serve, or set mcp.servers.argo.env.ARGO_REPO_ROOT manually (e.g. -OpenClawRepoRoot <repo>)."
    }
    $mcp = [ordered]@{}
    if ($root.Contains('mcp') -and $null -ne $root['mcp']) {
        foreach ($p in $root['mcp'].PSObject.Properties) { $mcp[$p.Name] = $p.Value }
    }
    $servers = [ordered]@{}
    if ($mcp.Contains('servers') -and $null -ne $mcp['servers']) {
        foreach ($p in $mcp['servers'].PSObject.Properties) { $servers[$p.Name] = $p.Value }
    }
    $argoServerObj = [ordered]@{
        command = 'node'
        args    = @($ArgoServer)
    }
    if ($envBlock.Count -gt 0) {
        $argoServerObj.env = $envBlock
    }
    $servers['argo'] = $argoServerObj
    if ($null -ne $GraphMcpServer) {
        $servers['graph-mcp'] = $GraphMcpServer
    }
    $mcp['servers'] = $servers
    $root['mcp'] = $mcp
    New-Item -ItemType Directory -Force -Path $OpenClawHome | Out-Null
    $json = $root | ConvertTo-Json -Depth 12
    [System.IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

function ConvertTo-TomlString {
    # Encode a value as a TOML basic string (escape backslash + double quote).
    param([string]$Value)
    return '"' + ($Value -replace '\\', '\\\\' -replace '"', '\"') + '"'
}

function Write-CodexMcpConfig {
    # Register the argo and graph-mcp MCP servers in the Codex config file
    # (~/.codex/config.toml). Codex stores MCP servers as standard TOML tables
    # [mcp_servers.<name>] (NOT the JSON/YAML shapes the other hosts use), so
    # this is a text-level table upsert:
    #   - the previous managed tables ([mcp_servers.argo], [mcp_servers.argo.env],
    #     [mcp_servers.graph-mcp]) are removed first, so a re-deploy replaces
    #     rather than duplicates them (duplicate TOML tables are a parse error);
    #   - every unrelated config.toml key (the desktop app's own settings, other
    #     MCP servers, plugins, marketplaces) is preserved verbatim;
    #   - the file is written without a BOM.
    #
    # Workspace: Codex spawns every stdio MCP server with the SESSION workspace
    # as its process cwd and without ARGO_* env (verified), and argo-paths.js
    # falls back to process.cwd() when ARGO_REPO_ROOT is unset. So, like
    # OpenCode / DeepSeek Harness, the single global argo server FOLLOWS whichever
    # workspace the user opened in Codex and ARGO_REPO_ROOT is NOT pinned by
    # default. Pass -RepoRoot to pin a fixed workspace instead (opt-in).
    param(
        [string]$ConfigPath,
        [string]$ArgoServer,
        [string]$GraphMcpUrl,
        [string]$RepoRoot
    )
    $targetHeaders = @('[mcp_servers.argo]', '[mcp_servers.argo.env]', '[mcp_servers.graph-mcp]')
    $existing = if (Test-Path $ConfigPath) { [System.IO.File]::ReadAllText($ConfigPath) } else { '' }
    $lines = if ($existing -eq '') { @() } else { $existing -split "\r?\n" }

    $kept = New-Object System.Collections.Generic.List[string]
    $i = 0
    while ($i -lt $lines.Count) {
        $trim = $lines[$i].Trim()
        if ($targetHeaders -contains $trim) {
            # Skip the header and its body up to the next top-level table header.
            $i++
            while ($i -lt $lines.Count -and -not $lines[$i].TrimStart().StartsWith('[')) { $i++ }
            continue
        }
        $kept.Add($lines[$i])
        $i++
    }
    while ($kept.Count -gt 0 -and $kept[$kept.Count - 1].Trim() -eq '') { $kept.RemoveAt($kept.Count - 1) }

    $blocks = New-Object System.Collections.Generic.List[string]
    $blocks.Add((@('[mcp_servers.argo]', 'command = "node"', "args = [$(ConvertTo-TomlString $ArgoServer)]") -join "`n"))
    if (-not [string]::IsNullOrWhiteSpace($RepoRoot)) {
        $blocks.Add(("[mcp_servers.argo.env]`nARGO_REPO_ROOT = $(ConvertTo-TomlString $RepoRoot)"))
    }
    $blocks.Add(("[mcp_servers.graph-mcp]`nurl = $(ConvertTo-TomlString $GraphMcpUrl)"))

    $result = ($kept -join "`n")
    if ($result.Trim() -ne '') { $result = $result.TrimEnd() + "`n`n" }
    $result += ($blocks -join "`n`n") + "`n"

    New-Item -ItemType Directory -Force -Path (Split-Path $ConfigPath) | Out-Null
    [System.IO.File]::WriteAllText($ConfigPath, $result, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "  Codex MCP: argo (stdio) + graph-mcp (streamable http) -> $ConfigPath"
}

function Write-DshManagedBlock {
    # Text-level upsert of a marker-delimited block into a file (used for the
    # managed rows in ~/.dsh/cordis.patch.yml): replaces the previous managed
    # block and preserves surrounding content. No YAML dependency needed.
    param(
        [string]$Path,
        [string]$Block,
        [string]$MarkerStart,
        [string]$MarkerEnd
    )
    New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
    $existing = if (Test-Path $Path) { Get-Content $Path -Raw -Encoding UTF8 } else { '' }
    $startIdx = $existing.IndexOf($MarkerStart)
    $endIdx = if ($startIdx -ge 0) { $existing.IndexOf($MarkerEnd, $startIdx) } else { -1 }
    if ($startIdx -ge 0 -and $endIdx -ge 0) {
        $endIdx += $MarkerEnd.Length
        $combined = $existing.Substring(0, $startIdx).TrimEnd()
        if ($combined.Length -gt 0) { $combined += "`n`n" }
        $combined += $Block
        $after = $existing.Substring($endIdx).TrimStart()
        if ($after.Length -gt 0) { $combined += "`n`n" + $after }
        [System.IO.File]::WriteAllText($Path, $combined, (New-Object System.Text.UTF8Encoding $false))
    } else {
        $combined = $existing.TrimEnd()
        if ($combined.Length -gt 0) { $combined += "`n`n" }
        $combined += $Block + "`n"
        [System.IO.File]::WriteAllText($Path, $combined, (New-Object System.Text.UTF8Encoding $false))
    }
}

function New-DshWakeupPlugin {
    # Deploy the DSH wakeup-gate Cordis plugin under ~/.dsh/plugins by copying
    # the single-source bundle artifact dsh-argo-wakeup/index.js (generated from
    # the <WakeupGuideline> block of argo/rules/archgraph.instructions.md by
    # scripts/gen-dsh-plugins.js). Copying - not regenerating a template here -
    # keeps the deployed plugin and the shipped bundle byte-identical, so the
    # gate text has exactly one source and cannot fork.
    param(
        [string]$DshHome
    )
    $source = Join-Path (Join-Path $repoRoot 'dsh-argo-wakeup') 'index.js'
    if (-not (Test-Path $source)) {
        Write-Warning "  $source not found; DSH wakeup plugin skipped."
        return $null
    }
    $dir = Join-Path (Join-Path $DshHome 'plugins') 'dsh-argo-wakeup'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $indexPath = Join-Path $dir 'index.js'
    Copy-Item -Force -Path $source -Destination $indexPath
    Write-Host "  DSH wakeup plugin <- $source (single source)"
    return $indexPath
}

function New-DshWorkspaceBridge {
    # Deploy the DSH workspace bridge plugin under ~/.dsh/plugins by copying the
    # single-source bundle artifact dsh-argo-workspace/index.js. It connects
    # directly to the argo MCP server (no dsh-mcp-client row needed) with a
    # zero-dependency minimal MCP stdio client, registers every tool as
    # mcp__argo__* and injects the current session's workspace directory
    # (SessionHeader.cwd) as the per-call `workspaceRoot`, so ONE dsh instance
    # follows whichever workspace the user switched to - no model-visible
    # parameters, no internal tool names, no restart. Copying (not embedding a
    # template) keeps the deployed plugin and the shipped bundle identical.
    param(
        [string]$DshHome
    )
    $source = Join-Path (Join-Path $repoRoot 'dsh-argo-workspace') 'index.js'
    if (-not (Test-Path $source)) {
        Write-Warning "  $source not found; DSH workspace bridge skipped."
        return $null
    }
    $dir = Join-Path (Join-Path $DshHome 'plugins') 'dsh-argo-workspace'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $indexPath = Join-Path $dir 'index.js'
    Copy-Item -Force -Path $source -Destination $indexPath
    Write-Host "  DSH workspace bridge <- $source (single source)"
    return $indexPath
}

function New-DshAgentPresets {
    # Generate DSH agent presets under ~/.dsh/.agent-presets/<id>/ from
    # argo/agents/*.agent.md (the same single source the Copilot / Cursor /
    # OpenCode agent files are converted from). persona.md is a
    # frontmatter-stripped copy of the agent body; persona.js is a fixed
    # self-contained row that mounts it as the session persona
    # (deployment:persona section, order 0).
    param(
        [string]$DshHome,
        [string]$AgentsSrc
    )
    $files = @(Get-ChildItem -Path (Join-Path $AgentsSrc '*.agent.md') -ErrorAction SilentlyContinue)
    if ($files.Count -eq 0) {
        Write-Warning '  no *.agent.md files found; DSH agent presets skipped.'
        return
    }
    foreach ($file in $files) {
        $content = Get-Content $file.FullName -Raw -Encoding UTF8
        $m = [regex]::Match($content, '(?s)^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$')
        $name = ''
        $desc = ''
        $body = $content
        if ($m.Success) {
            $front = $m.Groups[1].Value
            $body = $m.Groups[2].Value.TrimStart("`r", "`n")
            $nm = [regex]::Match($front, '(?m)^name:\s*(.*)$')
            if ($nm.Success) { $name = $nm.Groups[1].Value.Trim().Trim('"').Trim("'") }
            $dm = [regex]::Match($front, '(?m)^description:\s*(.*)$')
            if ($dm.Success) { $desc = $dm.Groups[1].Value.Trim().Trim('"').Trim("'") }
        }
        $id = $file.BaseName -replace '\.agent$', ''
        if (-not $name) { $name = $id }
        $dir = Join-Path (Join-Path $DshHome '.agent-presets') $id
        New-Item -ItemType Directory -Force -Path $dir | Out-Null

        # preset.yml: display metadata (name + description).
        $presetYml = "name: $name`n"
        if ($desc) { $presetYml += "description: `"$($desc -replace '"', '\"')`"`n" }
        [System.IO.File]::WriteAllText((Join-Path $dir 'preset.yml'), $presetYml, (New-Object System.Text.UTF8Encoding $false))

        # persona.md: the agent body verbatim (single source: the .agent.md file).
        [System.IO.File]::WriteAllText((Join-Path $dir 'persona.md'), $body, (New-Object System.Text.UTF8Encoding $false))

        # agent.cordis.yml: mount the local persona row.
        $cordisYml = @"
# ArchGraph agent preset "$name" - generated by install-argo.ps1 from
# argo/agents/$($file.Name) (single source of truth; this file is a deployment
# artifact, do not edit by hand). The persona is the frontmatter-stripped agent
# body (persona.md), mounted as the session's deployment:persona section.
- id: persona
  name: './persona.js'
"@
        [System.IO.File]::WriteAllText((Join-Path $dir 'agent.cordis.yml'), $cordisYml, (New-Object System.Text.UTF8Encoding $false))

        # persona.js: fixed row implementation.
        $personaJs = @'
// persona row for an ArchGraph agent preset (generated by install-argo.ps1).
// Loads persona.md next to this file and registers it as the
// deployment:persona system-prompt section (order 0), shadowing the
// deployment persona for the session that mounts this preset.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
export const name = 'persona'
export const inject = ['systemPrompt']
export function apply(ctx) {
  const text = readFileSync(fileURLToPath(new URL('./persona.md', import.meta.url)), 'utf8')
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona',
    order: 0,
    text,
  }), 'persona.section()')
}
'@
        [System.IO.File]::WriteAllText((Join-Path $dir 'persona.js'), $personaJs, (New-Object System.Text.UTF8Encoding $false))
        Write-Host "  DSH agent preset generated -> $dir"
    }
}

function Get-OntologyPython {
    # Locate a Python 3 interpreter for the OPTIONAL ontology engine.
    foreach ($cand in @('python', 'py', 'python3')) {
        $c = Get-Command $cand -ErrorAction SilentlyContinue
        if ($c) { return $c }
    }
    return $null
}

function Install-OntologyEngineDeps {
    # Provision the OPTIONAL ontology-validation engine dependencies. Python 3 and
    # a JRE are PREREQUISITES: they are NOT auto-installed (installing a system
    # runtime could break a user's environment). When either is missing the deploy
    # STOPS with a clear alert so the user can install it and re-run. The Python
    # packages (pyshacl, owlready2) are installed via pip. Pass -SkipOntologyEngine
    # (or -SkipDeps) to skip this step entirely.
    Write-Host '==> Ontology validation engine (optional): checking python + java + pyshacl/owlready2'
    $py = Get-OntologyPython
    if (-not $py) {
        throw 'Python 3 is required for the ontology validation engine but was not found on PATH. Install Python 3 (https://www.python.org/downloads/), make sure "python" is on PATH, then re-run: argo-deploy. To skip this step entirely, re-run with -SkipOntologyEngine.'
    }
    Write-Host "  python: $($py.Source)"
    $java = Get-Command java -ErrorAction SilentlyContinue
    if (-not $java) {
        throw 'Java (a JRE, 11+) is required for OWL consistency (owlready2 + HermiT) but was not found on PATH. Install a JRE (e.g. Eclipse Temurin 17, https://adoptium.net/), then re-run: argo-deploy. To skip this step entirely, re-run with -SkipOntologyEngine.'
    }
    Write-Host "  java: $($java.Source)"
    Write-Host '  installing python packages: pyshacl owlready2'
    # Debian/Ubuntu (PEP 668) mark the system Python as externally managed, so a
    # user install needs --break-system-packages on Linux/macOS; Windows does not.
    $onWindows = ($PSVersionTable.PSVersion.Major -lt 6) -or $IsWindows
    $pipArgs = @('-m', 'pip', 'install', '--user', '--upgrade', '--disable-pip-version-check')
    if (-not $onWindows) { $pipArgs += '--break-system-packages' }
    $pipArgs += @('pyshacl', 'owlready2')
    & $py.Source @pipArgs | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "pip install of pyshacl/owlready2 failed (exit $LASTEXITCODE). Fix the Python environment, then re-run: argo-deploy."
    }
    $probe = (& $py.Source -c "import pyshacl, owlready2; print('ok')" 2>&1 | Out-String)
    if ($probe -notmatch 'ok') {
        throw "pyshacl/owlready2 import probe failed: $($probe.Trim()) . Fix the Python environment, then re-run: argo-deploy."
    }
    Write-Host '  pyshacl + owlready2: OK'
}

function Set-EnvFileValue {
    # Upsert KEY=VALUE in an env file (replaces an existing line for the key,
    # preserves every other line). Used to write the ontology-validation switch
    # into ~/.argo/.env so it is user-configurable in the config file.
    param([string]$Path, [string]$Key, [string]$Value)
    New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
    $existing = if (Test-Path $Path) { @(Get-Content $Path) } else { @() }
    $kept = New-Object System.Collections.Generic.List[string]
    foreach ($l in $existing) {
        if (-not $l.TrimStart().StartsWith("$Key=")) { $kept.Add($l) }
    }
    while ($kept.Count -gt 0 -and $kept[$kept.Count - 1].Trim() -eq '') { $kept.RemoveAt($kept.Count - 1) }
    $kept.Add("$Key=$Value")
    [System.IO.File]::WriteAllLines($Path, $kept, (New-Object System.Text.UTF8Encoding $false))
}

function Get-EnvFileValue {
    # Read the effective value of KEY from an env file (last occurrence wins,
    # comments ignored). Used to REPORT the current state instead of assuming it
    # from the presence of a command-line switch.
    param([string]$Path, [string]$Key)
    if (-not (Test-Path $Path)) { return '' }
    $value = ''
    foreach ($l in @(Get-Content $Path)) {
        $trimmed = $l.TrimStart()
        if ($trimmed.StartsWith('#') -or -not $trimmed.StartsWith("$Key=")) { continue }
        $value = $trimmed.Substring($Key.Length + 1).Trim()
    }
    return $value
}

function Show-OntologyValidationSwitch {
    # Expose the OPTIONAL ontology-validation host switch during deploy, with its
    # meaning and how to verify its value. It is a host-level (user) environment
    # variable, deliberately NOT written into the MCP server entries (which must
    # stay env-free so the workspace is resolved dynamically via MCP roots).
    param([string]$ArgoRoot)
    $cli = (Join-Path $ArgoRoot 'scripts\ontology-projection\cli.js') -replace '\\', '/'
    $cmdJson = '[{"name":"ontology","timings":["write","init"],"onError":"error","command":["node","' + $cli + '","--workspace","{workspaceRoot}","--graph","{graphPath}","--mode","{mode}"]}]'
    $py = Get-OntologyPython
    $pyName = if ($py) { ($py.Name -replace '\.exe$', '') } else { 'python' }
    Write-Host ''
    Write-Host '==> Ontology / axiom validation switch (host-level, OFF by default)'
    Write-Host '    ARGO_VALIDATION_EXTENSIONS = JSON list of external validators run at the'
    Write-Host '    framework write (delta subgraph) and init (whole graph) validation timings.'
    Write-Host '    Empty = disabled (default: no behaviour change). ARGO_ONTOLOGY_PYTHON picks'
    Write-Host '    the interpreter; ARGO_ONTOLOGY_ENGINE = real (default) | deterministic.'
    $envPath = Join-Path $ArgoRoot '.env'
    Write-Host "    Config file: $envPath   (verify:  Get-Content `"$envPath`")"
    if ($EnableOntologyValidation) {
        Set-EnvFileValue -Path $envPath -Key 'ARGO_ONTOLOGY_PYTHON' -Value $pyName
        Set-EnvFileValue -Path $envPath -Key 'ARGO_VALIDATION_EXTENSIONS' -Value $cmdJson
        Write-Host '    ENABLED (written to the .env file above). Values:'
        Write-Host "      ARGO_ONTOLOGY_PYTHON=$pyName"
        Write-Host "      ARGO_VALIDATION_EXTENSIONS=$cmdJson"
        Write-Host '    Restart the MCP host(s) so the argo server reloads ~/.argo/.env.'
        Write-Host '    Confirm the engine imports:'
        Write-Host "      $pyName -c `"import pyshacl, owlready2`""
    } else {
        # Report the EFFECTIVE state from the .env file, not from the absence of
        # the switch: an already-enabled validator must never be announced as
        # "Currently DISABLED" (that misleads the operator into re-enabling it).
        $current = Get-EnvFileValue -Path $envPath -Key 'ARGO_VALIDATION_EXTENSIONS'
        if ($current) {
            Write-Host '    Currently ENABLED (from the .env file above). Effective value:'
            Write-Host "      ARGO_VALIDATION_EXTENSIONS=$current"
            Write-Host '    To change it: re-run argo-deploy -EnableOntologyValidation, or edit the .env above.'
            Write-Host '    To disable it: set ARGO_VALIDATION_EXTENSIONS= (empty) in the .env above.'
        } else {
            Write-Host '    Currently DISABLED. Enable by either:'
            Write-Host '      - re-running:  argo-deploy -EnableOntologyValidation   (writes the key below to the .env), or'
            Write-Host '      - editing the .env above and setting:'
            Write-Host "        ARGO_VALIDATION_EXTENSIONS=$cmdJson"
        }
    }
}

Write-Host '==> Deploying Argo toolchain'

$schemaSrc = Join-Path $argoDir 'schema'
$schemaDest = Join-Path $ArgoRoot 'schema'
Write-Host "[1/22] argo\schema -> $schemaDest"
Copy-Tree -Source $schemaSrc -Destination $schemaDest

$scriptsSrc = Join-Path $argoDir 'scripts'
$scriptsDest = Join-Path $ArgoRoot 'scripts'
Write-Host "[2/22] argo\scripts -> $scriptsDest"
Copy-Tree -Source $scriptsSrc -Destination $scriptsDest
Write-CliShims -ArgoRoot $ArgoRoot -RepoRoot $repoRoot

$defaultsSrc = Join-Path $argoDir 'defaults'
$defaultsDest = Join-Path $ArgoRoot 'defaults'
Write-Host "[3/22] argo\defaults -> $defaultsDest"
Copy-Tree -Source $defaultsSrc -Destination $defaultsDest

$skillSrc = Join-Path (Join-Path $argoDir 'skills') 'argo-init'
$skillDest = Join-Path $SkillsRoot 'argo-init'
Write-Host "[4/22] argo\skills\argo-init -> $skillDest"
Copy-Tree -Source $skillSrc -Destination $skillDest
$reconcileSkillSrc = Join-Path (Join-Path $argoDir 'skills') 'ea-human-reconcile'
$diagSkillSrc = Join-Path (Join-Path $argoDir 'skills') 'agent-search-diagnosis'
$ontologySkillSrc = Join-Path (Join-Path $argoDir 'skills') 'ontology-authoring'
Write-Host "  argo\skills\ea-human-reconcile -> $SkillsRoot\ea-human-reconcile (EA human draft reconcile skill)"
Copy-Tree -Source $reconcileSkillSrc -Destination (Join-Path $SkillsRoot 'ea-human-reconcile')
Write-Host "  argo\skills\ontology-authoring -> $SkillsRoot\ontology-authoring (ontology / schema-bundle authoring procedure)"
Copy-Tree -Source $ontologySkillSrc -Destination (Join-Path $SkillsRoot 'ontology-authoring')
foreach ($s in $processSkillNames) {
    Write-Host "  argo\skills\$s -> $SkillsRoot\$s (on-demand process skill)"
    Copy-Tree -Source (Join-Path $argoDir "skills\$s") -Destination (Join-Path $SkillsRoot $s)
}
# agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to Copilot.

$ruleSrc = Join-Path (Join-Path $argoDir 'rules') 'archgraph.instructions.md'
$ruleDest = Join-Path $PromptsRoot 'archgraph.instructions.md'
Write-Host "[5/22] argo\rules\archgraph.instructions.md -> $ruleDest"
New-Item -ItemType Directory -Force -Path $PromptsRoot | Out-Null
Copy-Item -Force -Path $ruleSrc -Destination $ruleDest

$depsSrc = Join-Path $argoDir 'package.json'
$depsDest = Join-Path $ArgoRoot 'package.json'
Write-Host "[6/22] argo\package.json -> $depsDest"
Copy-Item -Force -Path $depsSrc -Destination $depsDest

$cursorSkillDest = Join-Path $CursorSkillsRoot 'argo-init'
Write-Host "[7/22] argo\skills\argo-init -> $cursorSkillDest (Cursor)"
Copy-Tree -Source $skillSrc -Destination $cursorSkillDest
Write-Host "  argo\skills\ea-human-reconcile -> $CursorSkillsRoot\ea-human-reconcile (Cursor)"
Copy-Tree -Source $reconcileSkillSrc -Destination (Join-Path $CursorSkillsRoot 'ea-human-reconcile')
Write-Host "  argo\skills\ontology-authoring -> $CursorSkillsRoot\ontology-authoring (Cursor: ontology authoring procedure)"
Copy-Tree -Source $ontologySkillSrc -Destination (Join-Path $CursorSkillsRoot 'ontology-authoring')
foreach ($s in $processSkillNames) {
    Write-Host "  argo\skills\$s -> $CursorSkillsRoot\$s (Cursor: on-demand process skill)"
    Copy-Tree -Source (Join-Path $argoDir "skills\$s") -Destination (Join-Path $CursorSkillsRoot $s)
}
# agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to Cursor.

$mcpBridgeSrc = Join-Path $argoDir 'mcp-bridges'
$mcpBridgeDest = Join-Path $CursorMcpBridgesRoot ''
Write-Host "  argo\mcp-bridges -> $mcpBridgeDest (Cursor graph-mcp stdio bridge)"
Copy-Tree -Source $mcpBridgeSrc -Destination $mcpBridgeDest

$openCodeSkillDest = Join-Path $OpenCodeSkillsRoot 'argo-init'
Write-Host "[8/22] argo\skills\argo-init -> $openCodeSkillDest (OpenCode)"
Copy-Tree -Source $skillSrc -Destination $openCodeSkillDest
Write-Host "  argo\skills\ea-human-reconcile -> $OpenCodeSkillsRoot\ea-human-reconcile (OpenCode)"
Copy-Tree -Source $reconcileSkillSrc -Destination (Join-Path $OpenCodeSkillsRoot 'ea-human-reconcile')
Write-Host "  argo\skills\agent-search-diagnosis -> $OpenCodeSkillsRoot\agent-search-diagnosis (OpenCode-only: assumes opencode session export)"
Copy-Tree -Source $diagSkillSrc -Destination (Join-Path $OpenCodeSkillsRoot 'agent-search-diagnosis')
Write-Host "  argo\skills\ontology-authoring -> $OpenCodeSkillsRoot\ontology-authoring (OpenCode: ontology authoring procedure)"
Copy-Tree -Source $ontologySkillSrc -Destination (Join-Path $OpenCodeSkillsRoot 'ontology-authoring')
foreach ($s in $processSkillNames) {
    Write-Host "  argo\skills\$s -> $OpenCodeSkillsRoot\$s (OpenCode: on-demand process skill)"
    Copy-Tree -Source (Join-Path $argoDir "skills\$s") -Destination (Join-Path $OpenCodeSkillsRoot $s)
}

Write-Host "[9/22] argo\rules\archgraph.instructions.md -> $OpenCodeAgentsPath (OpenCode global AGENTS.md)"
Add-AgentsRule -AgentsPath $OpenCodeAgentsPath -RulePath $ruleSrc

$agentsSrc = Join-Path $argoDir 'agents'
Write-Host "[10/22] argo\agents -> $CopilotAgentsRoot (Copilot user-level)"
Copy-Agents -Source $agentsSrc -Destination $CopilotAgentsRoot

Write-Host "[11/22] argo\agents -> $CursorAgentsRoot (Cursor user-level, converted to .md)"
Copy-Agents -Source $agentsSrc -Destination $CursorAgentsRoot -Target cursor

Write-Host "[12/22] argo\agents -> $OpenCodeAgentsRoot (OpenCode user-level, converted to .md)"
Copy-Agents -Source $agentsSrc -Destination $OpenCodeAgentsRoot -Target opencode

$pluginsSrc = Join-Path $argoDir 'plugins'
Write-Host "[13/22] argo\plugins -> $PluginsRoot (Argo opencode plugins)"
Copy-Tree -Source $pluginsSrc -Destination $PluginsRoot

$cursorRuleSrc = Join-Path (Join-Path $argoDir 'rules') 'archgraph.instructions.md'
$cursorRuleDest = Join-Path $CursorRulesRoot 'archgraph.mdc'
Write-Host "[14/22] argo\rules\archgraph.instructions.md -> $cursorRuleDest (Cursor global rule, alwaysApply)"
New-Item -ItemType Directory -Force -Path $CursorRulesRoot | Out-Null
Convert-RuleFile -SourceFile $cursorRuleSrc -DestinationFile $cursorRuleDest

if ($SkipDsh) {
    Write-Host 'Skipped DeepSeek Harness integration (-SkipDsh).'
} else {
    $ruleSrcContent = Get-Content $ruleSrc -Raw -Encoding UTF8
    $dshSkillDest = Join-Path (Join-Path $DshHome 'skills') 'argo-init'
    $patchPath = Join-Path $DshHome 'cordis.patch.yml'
    $argoServer = (Join-Path $ArgoRoot 'scripts\argo-mcp-server.js').Replace('\', '/')

    Write-Host "[15/22] argo\rules\archgraph.instructions.md -> $DshHome\AGENTS.md (DeepSeek Harness user-global rule, frontmatter stripped)"
    Write-DshAgentRule -DshHome $DshHome -RuleText $ruleSrcContent

    Write-Host "[16/22] argo\skills\argo-init -> $dshSkillDest (DeepSeek Harness skill)"
    Copy-Tree -Source (Join-Path $argoDir 'skills\argo-init') -Destination $dshSkillDest
    Write-Host "  argo\skills\ea-human-reconcile -> $DshHome\skills\ea-human-reconcile (DeepSeek Harness skill)"
    Copy-Tree -Source (Join-Path $argoDir 'skills\ea-human-reconcile') -Destination (Join-Path (Join-Path $DshHome 'skills') 'ea-human-reconcile')
    Write-Host "  argo\skills\ontology-authoring -> $DshHome\skills\ontology-authoring (DeepSeek Harness skill)"
    Copy-Tree -Source (Join-Path $argoDir 'skills\ontology-authoring') -Destination (Join-Path (Join-Path $DshHome 'skills') 'ontology-authoring')
    foreach ($s in $processSkillNames) {
        Write-Host "  argo\skills\$s -> $DshHome\skills\$s (DeepSeek Harness on-demand process skill)"
        Copy-Tree -Source (Join-Path $argoDir "skills\$s") -Destination (Join-Path (Join-Path $DshHome 'skills') $s)
    }
    # agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to DeepSeek Harness.

    Write-Host "[17/22] dsh-argo-wakeup\index.js (single source; gate from argo\rules\archgraph.instructions.md <WakeupGuideline>) -> $DshHome\plugins\dsh-argo-wakeup\index.js (DeepSeek Harness wakeup plugin)"
    $wakeupDshPath = New-DshWakeupPlugin -DshHome $DshHome

    Write-Host "[18/22] argo-workspace (argo + graph-mcp) + argo-wakeup rows -> $patchPath (DeepSeek Harness MCP bridges + wakeup plugin)"
    # The generated dsh-argo-workspace bridge connects directly to the argo
    # server (no dsh-mcp-client row), registers every tool as mcp__argo__* and
    # injects the current session's workspace (SessionHeader.cwd) as the
    # per-call workspaceRoot, so one dsh instance follows the workspace the
    # user switched to. The server honors the injected workspaceRoot
    # unconditionally.
    $bridgeDshPath = New-DshWorkspaceBridge -DshHome $DshHome
    # Deploy the federation Graph MCP stdio bridge next to the DSH plugins, so the
    # remote graph-mcp (registry_*/mirror_*/graph_*) mounts as an ordinary local
    # stdio server - the same bridge Cursor/Doubao already use.
    $dshBridgeDir = Join-Path $DshHome 'mcp-bridges'
    Copy-Tree -Source (Join-Path $argoDir 'mcp-bridges') -Destination $dshBridgeDir
    $dshGraphBridgePath = (Join-Path $dshBridgeDir 'graph-mcp-stdio.js').Replace('\', '/')
    if ($bridgeDshPath) {
        $bridgeUrl = 'file:///' + (($bridgeDshPath -replace '\\', '/').TrimStart('/'))
        # One bridge plugin mounts every server; the argo server follows the session
        # workspace (workspaceRoot), graph-mcp does not inject workspaceRoot.
        $serversYaml = "      servers:`n"
        $serversYaml += "        - id: argo`n          serverPath: '$argoServer'`n          injectWorkspaceRoot: true`n"
        $serversYaml += "        - id: graph-mcp`n          command: node`n          args:`n            - '$dshGraphBridgePath'`n          env:`n            GRAPH_MCP_URL: '$GraphMcpUrl'`n          injectWorkspaceRoot: false`n"
        $bridgeConfig = "    config:`n" + $serversYaml
        if ($DshWorkspaces) {
            $wsList = @($DshWorkspaces.Replace('\', '/').Split(';') | ForEach-Object { "        - $_" }) -join "`n"
            $bridgeConfig += "      workspaces:`n" + $wsList + "`n"
        }
        if ($DshCwd) {
            $bridgeConfig += "      cwd: $($DshCwd.Replace('\', '/'))`n"
        }
        $rows = "  - id: argo-workspace`n    name: '$bridgeUrl'`n" + $bridgeConfig
    } else {
        $rows = ''
    }
    if ($wakeupDshPath) {
        $pluginUrl = 'file:///' + (($wakeupDshPath -replace '\\', '/').TrimStart('/'))
        $rows += "  - id: argo-wakeup`n    name: '$pluginUrl'`n"
    }
    if ($rows) {
        $block = "# BEGIN ArchGraph ARGO deployment (managed by install-argo.ps1)`n- insert:`n" + $rows + "# END ArchGraph ARGO deployment"
        Write-DshManagedBlock -Path $patchPath -Block $block -MarkerStart '# BEGIN ArchGraph ARGO deployment' -MarkerEnd '# END ArchGraph ARGO deployment'
    }

    Write-Host "[19/22] argo\agents -> $DshHome\.agent-presets\<id> (DeepSeek Harness agent presets)"
    New-DshAgentPresets -DshHome $DshHome -AgentsSrc (Join-Path $argoDir 'agents')

    Write-Host "  graph-mcp registered for DeepSeek Harness as a stdio bridge -> $dshGraphBridgePath (GRAPH_MCP_URL=$GraphMcpUrl)"
    Write-Host "  Restart `dsh web` to activate the MCP bridges and the wakeup plugin;"
    Write-Host '  new sessions pick up the global rule and the argo-init skill automatically.'
    Write-Host '  The argo tools (mcp__argo__*) auto-follow the workspace the user switched to'
    Write-Host '  in one dsh instance - no restart needed between workspaces (the server honors'
    Write-Host '  the injected workspaceRoot unconditionally).'
}

if ($SkipOpenClaw) {
    Write-Host 'Skipped OpenClaw integration (-SkipOpenClaw).'
} else {
    $ruleSrcContent = Get-Content $ruleSrc -Raw -Encoding UTF8
    $openClawSkillDest = Join-Path $OpenClawHome 'skills\argo-init'
    $openClawAgentsDest = Join-Path $OpenClawWorkspace 'AGENTS.md'

    Write-Host '==> Deploying OpenClaw integration'
    Write-Host "[20/22] argo\rules\archgraph.instructions.md -> $openClawAgentsDest (OpenClaw workspace AGENTS.md, frontmatter stripped)"
    Write-OpenClawAgentRule -OpenClawWorkspace $OpenClawWorkspace -RuleText $ruleSrcContent

    Write-Host "[21/22] argo\skills\argo-init -> $openClawSkillDest (OpenClaw managed skill, all agents)"
    Copy-Tree -Source (Join-Path $argoDir 'skills\argo-init') -Destination $openClawSkillDest
Write-Host "  argo\skills\ea-human-reconcile -> $OpenClawHome\skills\ea-human-reconcile (OpenClaw managed skill, all agents)"
Copy-Tree -Source (Join-Path $argoDir 'skills\ea-human-reconcile') -Destination (Join-Path (Join-Path $OpenClawHome 'skills') 'ea-human-reconcile')
Write-Host "  argo\skills\ontology-authoring -> $OpenClawHome\skills\ontology-authoring (OpenClaw managed skill, all agents)"
Copy-Tree -Source (Join-Path $argoDir 'skills\ontology-authoring') -Destination (Join-Path (Join-Path $OpenClawHome 'skills') 'ontology-authoring')
foreach ($s in $processSkillNames) {
    Write-Host "  argo\skills\$s -> $OpenClawHome\skills\$s (OpenClaw managed on-demand process skill, all agents)"
    Copy-Tree -Source (Join-Path $argoDir "skills\$s") -Destination (Join-Path (Join-Path $OpenClawHome 'skills') $s)
}
# agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to OpenClaw.

    Write-Host '  OpenClaw injects AGENTS.md into Project Context on every session, so the wakeup'
    Write-Host '  gate (UNCONDITIONAL STARTUP GATE) is active on the next OpenClaw session; restart'
    Write-Host '  the OpenClaw gateway (openclaw gateway restart) if it is already running.'
}

if ($SkipDoubao) {
    Write-Host 'Skipped Doubao integration (-SkipDoubao).'
} else {
    # Doubao (desktop agent mode) skill discovery. Doubao adopts the Anthropic
    # Agent Skills spec and loads user skills from
    #   <workspace>/.user_skills/<name>/SKILL.md  (per-session workspace root)
    # plus a global user root
    #   ~/Doubao/skills/<name>/SKILL.md
    # Doubao exposes no AGENTS.md-equivalent always-on instruction file, so the
    # WakeupGuideline / unconditional startup gate has no hook (skills are the
    # fully ported surface). MCP servers are registered through Doubao's in-app
    # custom connector UI (STDIO), not a config file, so the installer emits a
    # copy-paste connector recipe instead of writing a config.
    # agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to Doubao.
    $doubaoSkills = @('argo-init', 'ea-human-reconcile', 'ontology-authoring') + $processSkillNames
    $doubaoSkillsSrc = Join-Path $argoDir 'skills'
    Write-Host '==> Deploying Doubao (desktop agent mode) integration'
    Copy-DoubaoSkills -Root (Join-Path $DoubaoWorkspace '.user_skills') -SourceSkillsRoot $doubaoSkillsSrc -SkillNames $doubaoSkills -Label 'workspace .user_skills'
    Copy-DoubaoSkills -Root (Join-Path $DoubaoHome 'skills') -SourceSkillsRoot $doubaoSkillsSrc -SkillNames $doubaoSkills -Label 'global ~/Doubao/skills'
    # Entry skill: the single-source ARGO rules packaged as a Doubao skill whose
    # always-in-context description states the STEP 0 gate and the mandate to
    # load it before any intent-graph read/write. This is the closest Doubao
    # allows to an always-on rule (skills have no system-prompt hook).
    $doubaoRule = Join-Path $argoDir 'rules\archgraph.instructions.md'
    foreach ($doubaoRoot in @((Join-Path $DoubaoWorkspace '.user_skills'), (Join-Path $DoubaoHome 'skills'))) {
        $entryDir = Join-Path $doubaoRoot 'archgraph-argo'
        New-Item -ItemType Directory -Force -Path $entryDir | Out-Null
        Convert-RuleToSkill -RuleFile $doubaoRule -DestinationFile (Join-Path $entryDir 'SKILL.md')
        Write-Host "  entry skill (ARGO rules) -> $(Join-Path $entryDir 'SKILL.md')"
    }
    Write-Host '  Doubao injects each skill''s name + description into context and loads the'
    Write-Host '  body on trigger; new skills are picked up on the next agent session.'
    $doubaoBridgeDir = Join-Path $ArgoRoot 'mcp-bridges'
    Copy-Tree -Source (Join-Path $argoDir 'mcp-bridges') -Destination $doubaoBridgeDir
    $doubaoBridgePath = Join-Path $doubaoBridgeDir 'graph-mcp-stdio.js'
    if (-not (Test-Path $doubaoBridgePath)) { $doubaoBridgePath = '' }
    Write-DoubaoMcpRecipe -RecipePath (Join-Path $ArgoRoot 'doubao-mcp.json') -ArgoServer (Join-Path $ArgoRoot 'scripts\argo-mcp-server.js') -BridgePath $doubaoBridgePath -GraphMcpUrl $GraphMcpUrl
    Write-Host '  the argo connector has no fixed workspace: it follows the workspace you'
    Write-Host '  select in Doubao (MCP roots / connector workingDirectory), like OpenCode/DSH.'
    Write-Host '  note: Doubao has no AGENTS.md-equivalent always-on rule file, so the ARGO'
    Write-Host '  WakeupGuideline / unconditional startup gate is not deployed (no hook).'
}

if ($SkipDeps) {
    Write-Host 'Skipped dependency install (-SkipDeps).'
} elseif (Get-Command npm -ErrorAction SilentlyContinue) {
    Write-Host "==> Installing Node dependencies in $ArgoRoot"
    $vendorDir = Join-Path $PSScriptRoot 'vendor'
    Push-Location $ArgoRoot
    try {
        $vendorTgzs = @(Get-ChildItem -Path $vendorDir -Filter '*.tgz' -ErrorAction SilentlyContinue)
        if ($vendorTgzs.Count -gt 0) {
            foreach ($tgz in $vendorTgzs) {
                Write-Host "  installing bundled $($tgz.Name)"
                npm install --no-save --omit=dev --no-audit --no-fund $tgz.FullName
                if ($LASTEXITCODE -ne 0) {
                    throw "npm install $($tgz.Name) failed with exit code $LASTEXITCODE"
                }
            }
        } else {
            npm install --omit=dev --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                throw "npm install failed with exit code $LASTEXITCODE"
            }
        }
    } finally {
        Pop-Location
    }
} else {
    Write-Warning 'npm was not found on PATH; skipped dependency install.'
}

if ($SkipDeps -or $SkipOntologyEngine) {
    Write-Host 'Skipped ontology-validation engine dependency install.'
} else {
    Install-OntologyEngineDeps
}

if ($SkipEnv) {
    Write-Host 'Skipped .env generation (-SkipEnv).'
} else {
    $envPath = Join-Path $ArgoRoot '.env'

    # Load existing values so we can skip prompting for variables that already
    # hold a non-empty value. Missing or empty variables still get prompted.
    $existing = @{}
    if (Test-Path $envPath) {
        foreach ($line in Get-Content $envPath) {
            $line = $line.Trim()
            if (-not $line -or $line.StartsWith('#')) { continue }
            $sep = $line.IndexOf('=')
            if ($sep -le 0) { continue }
            $key = $line.Substring(0, $sep).Trim()
            if ($key) {
                $existing[$key] = $line.Substring($sep + 1).Trim()
            }
        }
    }

    Write-Host ''
    Write-Host '==> Configure .env (existing non-empty values are kept; press Enter to leave a value empty)'
    $envKeys = @(
        'ARGO_EMBEDDING_BASE_URL',
        'ARGO_EMBEDDING_MODEL',
        'ARGO_EMBEDDING_PROVIDER',
        'ARGO_EMBEDDING_MODEL_VERSION',
        'ARGO_EMBEDDING_DIMENSIONS',
        'ARGO_NEO4J_DATABASE_URL',
        'ARGO_NEO4J_DATABASE_USERNAME',
        'ARGO_NEO4J_DATABASE_PASSWORD',
        'QWEN_KEY',
        'ARGO_LIVE_PROVIDER_E2E',
        'ARGO_W31_LIVE_MUTATION_VECTOR_E2E'
    )

    $lines = @('# Argo live-provider and Neo4j configuration.')
    foreach ($key in $envKeys) {
        $existingValue = $null
        if ($existing.ContainsKey($key)) {
            $existingValue = $existing[$key]
        }

        if ($null -ne $existingValue -and -not [string]::IsNullOrWhiteSpace([string]$existingValue)) {
            $value = $existingValue
        } else {
            $value = Read-Host $key
        }

        $lines += "$key=$value"
    }

    # Preserve any extra keys already present in .env but not part of the
    # interactive prompt list (e.g. semantic retrieval tuning: hybrid/rerank/
    # thresholds). Without this a re-deploy would silently drop them. They are
    # documented in argo/.env.example.
    foreach ($key in ($existing.Keys | Sort-Object)) {
        if ($envKeys -notcontains $key) {
            $lines += "$key=$($existing[$key])"
        }
    }

    [System.IO.File]::WriteAllLines(
        $envPath,
        $lines,
        (New-Object System.Text.UTF8Encoding $false)
    )
    Write-Host "Wrote $envPath"
}

if ($SkipMcp) {
    Write-Host 'Skipped MCP configuration (-SkipMcp).'
} else {
    $argoServer = (Join-Path $ArgoRoot 'scripts\argo-mcp-server.js').Replace('\', '/')
    # graph-mcp is a Streamable HTTP remote MCP endpoint. Its config shape is
    # HOST-SPECIFIC (each host's mcp.json schema is different):
    #   - OpenCode  (opencode.json mcp.<name>): {type: remote, url, enabled}
    #   - Cursor    (mcp.json mcpServers.<name>): stdio bridge — Cursor dials
    #     remote url servers over SSE GET /mcp, which the Streamable HTTP
    #     endpoint answers with 404, so graph-mcp is exposed as a local stdio
    #     bridge (graph-mcp-stdio.js) that forwards to the remote over POST.
    #   - VS Code   (mcp.json servers.<name>): {type: http, url}
    #   - OpenClaw  (openclaw.json mcp.servers.<name>): {url, transport:
    #     streamable-http} — keyed by transport, not by a type alias.
    # Reusing one uniform {type: remote} entry across hosts is INVALID for
    # Cursor / VS Code / OpenClaw and makes the server fail to load.
    $graphMcpOpenCode = [ordered]@{
        type    = 'remote'
        url     = $GraphMcpUrl
        enabled = $true
    }
    $graphMcpBridgePath = (Join-Path $CursorMcpBridgesRoot 'graph-mcp-stdio.js').Replace('\', '/')
    $graphMcpCursor = [ordered]@{
        type    = 'stdio'
        command = 'node'
        args    = @($graphMcpBridgePath)
        env     = [ordered]@{
            GRAPH_MCP_URL = $GraphMcpUrl
        }
    }
    $graphMcpVSCode = [ordered]@{
        type = 'http'
        url  = $GraphMcpUrl
    }
    $openClawGraphMcpServer = [ordered]@{
        url       = $GraphMcpUrl
        transport = 'streamable-http'
        enabled   = $true
    }

    Write-Host '==> Registering argo MCP server in VS Code (GitHub Copilot)'
    $mcpPath = if ($McpPath) { $McpPath } else { Join-Path $env:APPDATA 'Code\User\mcp.json' }
    Write-McpConfig -Path $mcpPath -ServersKey 'servers' -ServerConfig ([ordered]@{
        type    = 'stdio'
        command = 'node'
        args    = @($argoServer)
    }) -ExtraServers ([ordered]@{ 'graph-mcp' = $graphMcpVSCode })
    Write-Host "argo MCP config written -> $mcpPath"

    Write-Host '==> Registering argo MCP server in Cursor'
    Write-McpConfig -Path $CursorMcpPath -ServersKey 'mcpServers' -ServerConfig ([ordered]@{
        type    = 'stdio'
        command = 'node'
        args    = @($argoServer)
        env     = [ordered]@{
            ARGO_WORKSPACE_ROOT_TRUSTED = '1'
        }
    }) -ExtraServers ([ordered]@{ 'graph-mcp' = $graphMcpCursor })
    Write-Host "argo MCP config written -> $CursorMcpPath"
    Write-Host "  graph-mcp registered as stdio bridge -> $graphMcpBridgePath"
    $cursorHookScript = (Join-Path $ArgoRoot 'scripts\cursor-argo-workspace-hook.js').Replace('\', '/')
    $effectiveCursorHooksPath = if ($CursorHooksPath) { $CursorHooksPath } else { Join-Path (Split-Path -Parent $CursorMcpPath) 'hooks.json' }
    Write-CursorWorkspaceHook -Path $effectiveCursorHooksPath -HookScriptPath $cursorHookScript
    Write-Host "  cursor preToolUse workspace hook -> $effectiveCursorHooksPath"

    Write-Host '==> Registering argo MCP server in OpenCode'
    Write-McpConfig -Path $OpenCodeConfigPath -ServersKey 'mcp' -ServerConfig ([ordered]@{
        type    = 'local'
        command = @('node', $argoServer)
        enabled = $true
    }) -ExtraServers ([ordered]@{ 'graph-mcp' = $graphMcpOpenCode })
    Write-Host "argo MCP config written -> $OpenCodeConfigPath"

    if (-not $SkipOpenClaw) {
        # The repo root to pin for OpenClaw defaults to the installer's own
        # location; -OpenClawRepoRoot overrides it (e.g. for tests or when the
        # installer runs from a non-workspace npm-global package dir).
        $openClawRepoRoot = if ($OpenClawRepoRoot) { $OpenClawRepoRoot } else { $repoRoot }
        Write-Host "[22/22] argo MCP server -> $(Join-Path $OpenClawHome 'openclaw.json') (OpenClaw mcp.servers.argo, env.ARGO_REPO_ROOT pinned)"
        Write-OpenClawMcpConfig -OpenClawHome $OpenClawHome -RepoRoot $openClawRepoRoot -ArgoServer $argoServer -GraphMcpServer $openClawGraphMcpServer
    }
}

if ($OpenCodeSystemConfigPath -and -not $isWindowsHost) {
    # OpenCode also merges a system-level managed config directory (Linux/WSL
    # default: /etc/opencode). Deploy the whole framework config there - rules,
    # skills and plugins in addition to MCP - so agents launched by an external
    # control plane (usually as root) keep working when the user-level
    # ~/.config/opencode layer is missing or unusable. Opt-in: an empty path
    # keeps the historical behaviour and never creates /etc/opencode.
    Write-Host "==> Deploying OpenCode system managed config -> $OpenCodeSystemConfigPath"
    try {
        $systemSkillsRoot = Join-Path (Split-Path -Parent $OpenCodeSystemConfigPath) 'skills'
        $systemArgoServer = (Join-Path $ArgoRoot 'scripts\argo-mcp-server.js').Replace('\', '/')
        Write-OpenCodeSystemConfig `
            -ConfigPath $OpenCodeSystemConfigPath `
            -SkillsRoot $systemSkillsRoot `
            -PluginsRoot $PluginsRoot `
            -RulePath $ruleSrc `
            -ArgoServer $systemArgoServer `
            -GraphMcpUrl $GraphMcpUrl `
            -RemoveRuleFromAgentsPath $OpenCodeAgentsPath `
            -SkipMcp:$SkipMcp
        Write-Host "managed config written -> $OpenCodeSystemConfigPath (AGENTS.md, skills, mcp, plugin)"
    } catch {
        Write-Warning "Could not update the OpenCode system managed config at ${OpenCodeSystemConfigPath}: $($_.Exception.Message) Continuing without it."
    }
} elseif (-not $isWindowsHost) {
    # Linux/WSL-only hint: the system managed layer is a POSIX deployment
    # concern (/etc/opencode). On Windows the default deploy stays byte-for-byte
    # identical, so it must not even add an output line.
    Write-Host '  OpenCode system managed config skipped (set -OpenCodeSystemConfigPath or OPENCODE_SYSTEM_CONFIG_PATH to deploy /etc/opencode).'
}

if ($SkipCodex) {
    Write-Host 'Skipped Codex integration (-SkipCodex).'
} else {
    $ruleSrcContent = Get-Content $ruleSrc -Raw -Encoding UTF8
    $codexAgentsPath = Join-Path $CodexHome 'AGENTS.md'
    $codexSkillsRoot = Join-Path $CodexHome 'skills'

    Write-Host '==> Deploying Codex integration'
    Write-Host "[Codex 1/3] argo\rules\archgraph.instructions.md -> $codexAgentsPath (Codex global AGENTS.md, frontmatter stripped)"
    Write-ArchGraphRuleBlock -DestPath $codexAgentsPath -RuleText $ruleSrcContent -Label 'Codex rule'

    Write-Host "[Codex 2/3] argo\skills -> $codexSkillsRoot (Codex user skills: argo-init, ea-human-reconcile, ontology-authoring + process skills)"
    Copy-DoubaoSkills -Root $codexSkillsRoot -SourceSkillsRoot (Join-Path $argoDir 'skills') -SkillNames (@('argo-init', 'ea-human-reconcile', 'ontology-authoring') + $processSkillNames) -Label 'Codex user skills'
    # agent-search-diagnosis is OpenCode-only (it assumes `opencode` session export); not deployed to Codex.

    if ($SkipMcp) {
        Write-Host '  Skipped Codex MCP registration (-SkipMcp).'
    } else {
        $codexConfigPath = Join-Path $CodexHome 'config.toml'
        Write-Host "[Codex 3/3] argo MCP (stdio) + graph-mcp -> $codexConfigPath (Codex config.toml)"
        Write-CodexMcpConfig -ConfigPath $codexConfigPath -ArgoServer $argoServer -GraphMcpUrl $GraphMcpUrl -RepoRoot $CodexRepoRoot
    }
    Write-Host '  Codex injects the global AGENTS.md into every session, so the wakeup gate is'
    Write-Host '  active on the next Codex session; skills load on trigger. Restart Codex so it'
    Write-Host '  picks up config.toml and the new skills.'
}

$wakeupPluginPath = Join-Path $PluginsRoot 'argo-wakeup.js'
if (Test-Path $wakeupPluginPath) {
    Write-Host '==> Registering argo-wakeup plugin in OpenCode'
    Register-OpenCodePlugin -ConfigPath $OpenCodeConfigPath -PluginFilePath $wakeupPluginPath
    Write-Host "argo-wakeup plugin registered -> $OpenCodeConfigPath"
}

# Agent-cost collector: the complete host-side writer of the single consolidated
# agent-cost log (<workspace>/.argo/temp/agent-cost-log.ndjson).
$costCollectorPath = Join-Path $PluginsRoot 'argo-cost-collector.js'
if (Test-Path $costCollectorPath) {
    Write-Host '==> Registering argo-cost-collector plugin in OpenCode'
    Register-OpenCodePlugin -ConfigPath $OpenCodeConfigPath -PluginFilePath $costCollectorPath
    Write-Host "argo-cost-collector plugin registered -> $OpenCodeConfigPath"
}

Show-OntologyValidationSwitch -ArgoRoot $ArgoRoot

Write-Host ''
Write-Host 'Argo deployment complete.'
