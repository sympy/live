/**
 * A SymPy Live extension that starts SymPy in the shell akin to isympy in IPython.
 *
 * This extension intentionally does not include any build step and is written in
 * JavaScript instead of having to be compiled from TypeScript. This is made
 * possible by the hand-written container at the end of this file.
 */
(function () {
  const NAME = "sympy-live";

  const STARTUP_COMMANDS = [
    "from sympy import *",
    "init_printing()",
    "x, y, z, t = symbols('x y z t')",
    "k, m, n = symbols('k m n', integer=True)",
    "f, g, h = symbols('f g h', cls=Function)",
  ];

  const BANNER_CODE = [
    "def _sympy_live_banner():",
    "    import sys",
    "    import sympy",
    "    flint = sys.modules.get('flint')",
    "    python = '%d.%d.%d' % sys.version_info[:3]",
    "    packages = f'SymPy {sympy.__version__}'",
    // docs.sympy.org only hosts the latest release and the development version.
    "    version = 'dev' if 'dev' in sympy.__version__ else 'latest'",
    "    docs = [f'https://docs.sympy.org/{version}/']",
    "    if flint is not None:",
    "        packages += f' and python-flint {flint.__version__}'",
    "        docs.append('https://python-flint.readthedocs.io/en/stable/')",
    "    return (",
    "        f'IPython console with {packages} '",
    "        f'(Python {python}-{sympy.utilities.misc.ARCH}) '",
    "        f'(ground types: {sympy.external.gmpy.GROUND_TYPES})\\n\\n'",
    "        'Documentation can be found at:\\n' + '\\n'.join(docs)",
    "    )",
    "print(_sympy_live_banner(), end='')",
    "del _sympy_live_banner",
  ];

  // Kernels that already have SymPy so that we start it once per kernel
  const started = new WeakSet();

  /**
   * The SymPy version to install. The landing pages pick a version with the `sympy`
   * URL parameter of the REPL; without it, we take the latest stable release.
   */
  function getRequirement() {
    const version = new URLSearchParams(window.location.search).get("sympy");
    return version && /^[\w.+!-]+$/.test(version)
      ? `sympy==${version}`
      : "sympy";
  }

  /**
   * Run code in the kernel without displaying it in the console.
   *
   * IPython counts and records everything it runs. Our code undoes that once
   * it is done, such that the first cell visitors run shows up to be "[1]".
   * @param kernel - the kernel to run the code in
   * @param lines - the lines of code to run
   * @returns - what the code printed
   */
  function runHidden(kernel, lines) {
    let output = "";
    const future = kernel.requestExecute({
      allow_stdin: false,
      code: [
        "try:",
        ...lines.map((line) => `    ${line}`),
        "except Exception as _error:",
        "    print(f'SymPy could not be started: {_error}', end='')",
        "finally:",
        "    _ip = get_ipython()",
        "    _ip.user_ns.pop(f'_i{_ip.execution_count}', None)",
        "    _ip.execution_count -= 1",
        "    _history = _ip.history_manager",
        "    _history.input_hist_parsed.pop()",
        "    _history.input_hist_raw.pop()",
        "    _history._i00, _history._i, _history._ii = _history._i, _history._ii, _history._iii",
        "    _ip.user_ns.update(_i=_history._i, _ii=_history._ii, _iii=_history._iii)",
        "    del _ip, _history",
      ].join("\n"),
      silent: true,
      stop_on_error: false,
      store_history: false,
    });
    future.onIOPub = (msg) => {
      if (msg.header.msg_type === "stream" && msg.content.name === "stdout") {
        output += msg.content.text;
      }
    };
    return future.done.then(() => output);
  }

  /**
   * Show the kernel's banner with a line about SymPy below it
   */
  function setBanner(shell, kernelBanner, line) {
    // No API for console banners yet...
    shell["_banner"]?.model.sharedModel.setSource(`${kernelBanner}\n\n${line}`);
  }

  /**
   * Install SymPy in the kernel of a console, run the startup commands
   * in a cell, and add SymPy's startup line to the banner
   */
  async function startSymPy(shell) {
    const kernel = shell.sessionContext.session?.kernel;
    if (!kernel) {
      console.warn("Kernel was expected but not found");
      return;
    }
    if (started.has(kernel)) {
      return;
    }
    started.add(kernel);

    // All of this has to go out before we await anything: the REPL runs the
    // code from its `code` URL parameters next, and that code expects SymPy.
    //
    // python-flint is installed first for SymPy to pick up its ground types when
    // it is imported. It may not have a wheel for the set Pyodide version, in which
    // case we can go on without it.
    const install = runHidden(kernel, [
      "import piplite as _piplite",
      `await _piplite.install('${getRequirement()}')`,
      "try:",
      "    await _piplite.install('python-flint')",
      "except Exception:",
      "    pass",
      "del _piplite",
    ]);
    // The startup commands are added in a cell for visitors to see what was run.
    const startup = shell.inject(STARTUP_COMMANDS.join("\n"));
    const banner = runHidden(kernel, BANNER_CODE);

    try {
      const info = await kernel.info;
      // The console writes the kernel's banner when the kernel starts, so we
      // wait for it to be done, or it would overwrite ours.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The empty lines hold space to prevent content layout shifts when the cell
      // below it arrives.
      setBanner(
        shell,
        info.banner,
        "Starting SymPy and python-flint ...\n\n\n\n\n",
      );

      await Promise.all([install, startup]);
      const line = await banner;
      setBanner(
        shell,
        info.banner,
        line.trim() || "SymPy could not be started.",
      );
    } catch (error) {
      // The kernel went away before we were done. This can happen,
      // for example, on a restart.
      console.warn("SymPy was not started:", error);
    }
  }

  const plugin = {
    id: `${NAME}:plugin`,
    description: "Starts SymPy in the kernels of the SymPy Live shell",
    autoStart: true,
    activate: (app, tracker) => {
      tracker.widgetAdded.connect(async (_, panel) => {
        const shell = panel.console;
        const { sessionContext } = shell;
        await sessionContext.ready;

        sessionContext.kernelChanged.connect(() => void startSymPy(shell));

        // A restart keeps the kernel connection, so we start SymPy again
        // once the kernel is back.
        let restarting = false;
        sessionContext.statusChanged.connect((_, status) => {
          const kernel = sessionContext.session?.kernel;
          if (status === "restarting" && kernel) {
            started.delete(kernel);
            restarting = true;
          } else if (status === "idle" && restarting) {
            restarting = false;
            void startSymPy(shell);
          }
        });

        await startSymPy(shell);
      });
    },
  };

  let shareScope = {};

  window._JUPYTERLAB = window._JUPYTERLAB || {};
  window._JUPYTERLAB[NAME] = {
    init: (scope) => {
      shareScope = scope;
    },
    get: async (module) => {
      if (module !== "./extension") {
        throw Error(`${NAME} has no module ${module}`);
      }
      // The tracker token has to be the one JupyterLab itself uses, so we take
      // the console package from what the app shares with its extensions.
      const versions = Object.values(shareScope["@jupyterlab/console"] || {});
      if (versions.length === 0) {
        throw Error("@jupyterlab/console is not shared by the app");
      }
      const factory = await (
        versions.find((version) => version.loaded) || versions[0]
      ).get();
      plugin.requires = [factory().IConsoleTracker];
      return () => ({ __esModule: true, default: plugin });
    },
  };
})();
