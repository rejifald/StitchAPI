// @vitest-environment jsdom
// The re-exported hooks reach `success` under StrictMode through THIS package's barrel (#879).
import { describeStrictMode } from '../../react/test/support/strict-mode';
import { useStitch, useStitchStream } from '../src';

describeStrictMode('react-native', { useStitch, useStitchStream });
