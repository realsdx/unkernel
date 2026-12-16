// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
/* Portable CPU loops for kwemu-chrome.mjs --streams. Keep the multiply
 * and add separately rounded on both targets so checksums compare bitwise. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#pragma STDC FP_CONTRACT OFF

enum { MAX = 32768 };
static double a[MAX], b[MAX];
static uint64_t words[MAX], links[MAX];

static uint64_t random_word(void)
{
	static uint64_t state = 123;
	state = state * UINT64_C(6364136223846793005) + 1;
	return state;
}

enum mode { SUM, DOT, NORM, AXPY, HASH, CHASE };

static __attribute__((noinline)) uint64_t run(enum mode mode, size_t n)
{
	uint64_t x = 0;
	double s = 0;
	switch (mode) {
	case SUM:
		for (size_t i = 0; i < n; i++)
			s += a[i];
		break;
	case DOT:
		for (size_t i = 0; i < n; i++)
			s += a[i] * b[i];
		break;
	case NORM:
		for (size_t i = 0; i < n; i++)
			s += __builtin_sqrt(a[i] * a[i] + b[i] * b[i] + 1e-9);
		break;
	case AXPY:
		for (size_t i = 0; i < n; i++)
			a[i] += 0.75 * b[i];
		return 0;
	case HASH:
		for (size_t i = 0; i < n; i++)
			x = (x ^ words[i]) * UINT64_C(0x100000001b3);
		return x;
	case CHASE: /* dependent loads, not a linear stream */
		for (size_t i = 0; i < n; i++)
			x = links[x];
		return x;
	}
	memcpy(&x, &s, sizeof x);
	return x;
}

int main(int argc, char **argv)
{
	static const char *names[] = {"sum", "dot", "norm", "axpy", "hash", "chase"};
	int n = argc > 2 ? atoi(argv[2]) : 16384;
	int rounds = argc > 3 ? atoi(argv[3]) : 750;
	if (argc < 2 || n < 1 || n > MAX || rounds < 1)
		return 2;
	int mode = 0;
	while (mode <= CHASE && strcmp(argv[1], names[mode]))
		mode++;
	if (mode > CHASE)
		return 2;
	for (int i = 0; i < n; i++) {
		words[i] = random_word();
		links[i] = (words[i] >> 32) % n;
		a[i] = ((int)(random_word() >> 48) - 32768) * 0.1073;
		b[i] = ((int)(random_word() >> 48) - 32768) * 0.2127;
	}
	uint64_t checksum = 0;
	for (int r = 0; r < rounds; r++) {
		checksum += run(mode, n);
		a[r % n] += 0.25;
		words[r % n]++;
		links[r % n] = (links[(r + 1) % n] + 1) % n;
	}
	if (mode == AXPY)
		checksum = run(SUM, n);
	printf("%s: %llx\n", names[mode], (unsigned long long)checksum);
	return 0;
}
