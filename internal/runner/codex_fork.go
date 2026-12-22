package runner

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"cc-webui/internal/codexhist"
	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// codexForkTimeout bounds `codex exec fork ...`. With no prompt the CLI forks
// from the local rollout and exits without a model call, so this is a short
// local operation; the bound only guards against a hung wrapper / app-server.
const codexForkTimeout = 60 * time.Second

// ForkCodex forks the session's codex thread into a new thread through the
// official CLI surface (`codex exec fork <thread-id>`) and returns the new
// thread id. No prompt is sent: the CLI only creates the forked rollout (whose
// session_meta carries history_base pointing back into the source rollout) and
// exits, so no model turn (and no token cost) is incurred. The new thread
// replays the inherited prefix via codexhist and continues with
// `codex exec resume <new-id>` (buildCodexArgs).
func (m *Manager) ForkCodex(sess *store.Session) (string, error) {
	if sess.ClaudeSessionID == "" {
		return "", errors.New("session has no codex session id")
	}
	cli := m.cfg().CLIByName(sess.CLI)
	if cli == nil {
		return "", fmt.Errorf("cli not found: %s", sess.CLI)
	}
	prov := m.cfg().ProviderByName(sess.Provider)
	resolvedCwd, err := ResolveCwd(sess.Cwd)
	if err != nil {
		return "", err
	}
	model := ""
	if prov != nil {
		model = prov.EffectiveModel(sess.ModelOverride)
	}
	args := m.buildCodexForkArgs(sess, cli, prov)

	ctx, cancel := context.WithTimeout(context.Background(), codexForkTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, cli.Path, args...)
	cmd.Dir = resolvedCwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		return nil
	}
	envMap := buildEnvMap(cli.EffectiveEnv(prov, model))
	cmd.Env = envMapToSlice(envMap)
	// No prompt: EOF immediately so the CLI forks and exits.
	cmd.Stdin = strings.NewReader("")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("start codex fork: %w", err)
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return "", fmt.Errorf("codex fork timed out")
	}

	forkID := ""
	sc := bufio.NewScanner(&stdout)
	sc.Buffer(make([]byte, 1024*1024), 8*1024*1024)
	for sc.Scan() {
		ev, ok := codexhist.ParseLive(sc.Bytes())
		if !ok {
			continue
		}
		if id := ev.SessionIDOf(); id != "" {
			forkID = id
			break
		}
	}
	if waitErr != nil || forkID == "" {
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg == "" {
			errMsg = strings.TrimSpace(stdout.String())
		}
		if errMsg == "" && waitErr != nil {
			errMsg = waitErr.Error()
		}
		if errMsg == "" {
			errMsg = "codex fork returned no thread id"
		}
		return "", fmt.Errorf("codex fork failed: %s", errMsg)
	}
	return forkID, nil
}

// buildCodexForkArgs assembles the `codex exec fork` argv. It mirrors
// buildCodexArgs' permission spelling: fork has no --sandbox flag, so the
// sandbox rides on `-c sandbox_mode=...` (bypassPermissions keeps its
// dedicated flag), and any -c override also pins cli.model_provider because
// some launcher wrappers drop their injected provider as soon as -c appears.
func (m *Manager) buildCodexForkArgs(sess *store.Session, cli *config.CLI, prov *config.Provider) []string {
	args := []string{"exec", "fork", "--json", "--skip-git-repo-check"}
	mode := sess.PermissionMode
	if mode == "" {
		mode = cli.PermissionMode
	}
	var overrides []string
	switch mode {
	case "bypassPermissions":
		args = append(args, "--dangerously-bypass-approvals-and-sandbox")
	case "plan", "readOnly":
		overrides = append(overrides, "-c", "sandbox_mode=read-only")
	default:
		overrides = append(overrides, "-c", "sandbox_mode=workspace-write")
	}
	if sess.EffortOverride != "" {
		overrides = append(overrides, "-c", "model_reasoning_effort="+sess.EffortOverride)
	}
	if prov != nil {
		if model := prov.EffectiveModel(sess.ModelOverride); model != "" {
			args = append(args, "-m", model)
		}
	}
	if len(overrides) > 0 && cli.ModelProvider != "" {
		args = append(args, "-c", "model_provider="+cli.ModelProvider)
	}
	args = append(args, overrides...)
	args = append(args, cli.Args...)
	args = append(args, sess.ClaudeSessionID)
	return args
}
