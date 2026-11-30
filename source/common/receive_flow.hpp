/*
Low Latency IPC Library for high-speed traffic
Copyright (C) 2019 - 2026 Narta Xaymar Dirks <info@xaymar.com>

SPDX-License-Identifier: BSD-3-Clause
*/

#pragma once
#include <datapath/socket.hpp>
#include "detail.hpp"

namespace datapath { namespace detail {
	// Internal, not part of the public API: lets the language bindings stop
	// reading one connection while the messages they queued for their own thread
	// (JavaScript, Python's recv()) are at a high-water mark. Blocking inside the
	// message handler instead would stall the I/O thread that other connections
	// share. A C++ handler needs none of this: it runs synchronously, so the
	// peer is already held back while it works.
	//
	// pause() is thread-safe; from inside the message handler no further message
	// is delivered after the current one. While paused nothing is read from the
	// peer, so its sends back up and return WouldBlock to it. A remote close is
	// noticed after resume(), behind the messages that came before it, unless
	// this side closes the connection. resume() delivers what was already
	// received first. The caller owns the paused state: one owner per socket.
	struct receive_flow {
		static void pause(datapath::socket& s)
		{
			s._impl->pause();
		}

		static void resume(datapath::socket& s)
		{
			s._impl->resume();
		}
	};
}} // namespace datapath::detail
