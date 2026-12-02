// React warns about updates outside act() unless the environment opts in; every cockpit test renders through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
