# Annotated fixture for manifests/opengrep-classes/mock-in-prod.yaml: a test module, excluded by path.
# ok: cw-mock-import-in-source-py
from faker import Faker
# ok: cw-mock-import-in-source-py
from unittest.mock import MagicMock

fake = Faker()
client = MagicMock()
