// Annotated fixture for manifests/opengrep-classes/mock-in-prod.yaml: a test file, excluded by path.
// ok: cw-mock-import-in-source-js
import { faker } from '@faker-js/faker';
// ok: cw-mock-import-in-source-js
import { fakeUsers } from './mocks/users.js';

export const user = { name: faker.person.fullName(), all: fakeUsers };
