# Modules

Domain code lives in `src/modules/{domain}/`; subfolders (`components/`, `hooks/`, `utils/`, `contexts/`, `sheets/`) on demand. One domain per module; shared code goes in `showcase/` or `session/`, not sibling-to-sibling imports. Route files in `src/app/` stay thin.
