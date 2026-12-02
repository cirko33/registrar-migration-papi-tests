// Copyright (C) Polkadot Fellows.
// This file is part of Polkadot.

// Polkadot is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// Polkadot is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.

// You should have received a copy of the GNU General Public License
// along with Polkadot. If not, see <http://www.gnu.org/licenses/>.

//! AHM v2 migration wiring: the Coretime-chain side of receiving account, proxy, registrar and
//! HRMP state from the relay chain.
//!
//! Compiled only with the `ahm-v2` feature, which released runtimes do not enable. The
//! integration tests turn it on to drive the real runtime.

pub mod lockdown;

use crate::{
	xcm_config::XcmRouter, AccountId, Balance, Balances, RegistrarPara, Runtime, RuntimeEvent,
	RuntimeHoldReason, UNITS,
};
use alloc::vec;
use codec::Encode;
use cumulus_primitives_core::AbridgedHostConfiguration;
use frame_support::{
	parameter_types,
	traits::{
		fungible::HoldConsideration, ConstU128, ConstU32, ConstantStoragePrice, Get,
		LinearStoragePrice,
	},
};
use frame_system::{EnsureNever, EnsureRoot};
use registrar_primitives::MessageToRelay;
use xcm::prelude::*;

impl pallet_ct_migrator::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type SendXcm = XcmRouter;
	type AdminOrigin = EnsureRoot<AccountId>;
	type Currency = Balances;
	type RuntimeHoldReason = RuntimeHoldReason;
	type PreMigrationCalls = lockdown::CallsEnabledBeforeMigration;
	type IntraMigrationCalls = lockdown::CallsEnabledDuringMigration;
	type PostMigrationCalls = frame_support::traits::Everything;
	type Registrar = RegistrarPara;
}

/// `RegistrarRelay::receive` on the relay chain, as this chain encodes it. The index is the one
/// `RegistrarRelay` has in the relay chain's `construct_runtime!`.
#[derive(Encode)]
enum RelayRuntimeCall {
	#[codec(index = 75)]
	RegistrarRelay(RegistrarRelayCall),
}

#[derive(Encode)]
enum RegistrarRelayCall {
	#[codec(index = 0)]
	Receive(MessageToRelay<AccountId>),
}

/// Sends registrar requests to the relay chain, where they land as this parachain's origin.
pub struct SendRegistrarToRelay;
impl pallet_registrar_para::SendToRelay for SendRegistrarToRelay {
	type AccountId = AccountId;

	fn send(message: MessageToRelay<AccountId>) -> Result<(), ()> {
		let call = RelayRuntimeCall::RegistrarRelay(RegistrarRelayCall::Receive(message)).encode();
		let program = Xcm(vec![
			UnpaidExecution { weight_limit: Unlimited, check_origin: None },
			Transact {
				origin_kind: OriginKind::Native,
				fallback_max_weight: None,
				call: call.into(),
			},
		]);
		send_xcm::<XcmRouter>(Location::parent(), program).map(|_| ()).map_err(|_| ())
	}
}

/// The relay chain's size limits, as the last relay state proof carried them.
pub struct RelayHostConfiguration;
impl Get<Option<AbridgedHostConfiguration>> for RelayHostConfiguration {
	fn get() -> Option<AbridgedHostConfiguration> {
		cumulus_pallet_parachain_system::HostConfiguration::<Runtime>::get()
	}
}

parameter_types! {
	// TODO(ahm-v2): placeholder prices, the relay chain's `ParaDeposit` and `ParaDataByteDeposit`.
	pub const ParaIdDeposit: Balance = 100 * UNITS;
	pub const ParaDataByteDeposit: Balance = UNITS / 1_000;
	pub const ReservationHoldReason: RuntimeHoldReason =
		RuntimeHoldReason::RegistrarPara(pallet_registrar_para::HoldReason::ParaIdReservation);
	pub const RegistrationHoldReason: RuntimeHoldReason =
		RuntimeHoldReason::RegistrarPara(pallet_registrar_para::HoldReason::Registration);
}

impl pallet_registrar_para::Config for Runtime {
	type ReservationConsideration = HoldConsideration<
		AccountId,
		Balances,
		ReservationHoldReason,
		ConstantStoragePrice<ParaIdDeposit, Balance>,
	>;
	type RegistrationConsideration = HoldConsideration<
		AccountId,
		Balances,
		RegistrationHoldReason,
		LinearStoragePrice<ConstU128<0>, ParaDataByteDeposit, Balance>,
	>;
	type SendToRelay = SendRegistrarToRelay;
	// The relay chain answers as `Superuser`, which lands here as Root.
	type RelayOrigin = EnsureRoot<AccountId>;
	type ParachainOrigin = EnsureNever<u32>;
	type ForceOrigin = EnsureRoot<AccountId>;
	type FirstPublicParaId = ConstU32<2000>;
	type MinCodeSize = ConstU32<9>;
	type HostConfiguration = RelayHostConfiguration;
	// In relay chain blocks.
	type PendingDeadline = ConstU32<600>;
	type BlockNumberProvider = cumulus_pallet_parachain_system::RelaychainDataProvider<Runtime>;
	type WeightInfo = pallet_registrar_para::weights::SubstrateWeight<Runtime>;
}

#[cfg(test)]
mod tests {
	use crate::{AccountId, Runtime, RuntimeCall};
	use codec::Encode;
	use pallet_ct_migrator::{accounts::PortableAccountOf, registrar::PortableParaOf};
	use pallet_rc2_migrator::{CtMigratorCall, CtRuntimeCall};

	/// Ensure the pallet + call index aligns.
	#[test]
	fn the_relay_chain_encodes_this_chains_calls_correctly() {
		assert_eq!(
			CtRuntimeCall::CtMigrator(CtMigratorCall::StartMigration).encode(),
			RuntimeCall::CtMigrator(pallet_ct_migrator::Call::<Runtime>::start_migration {})
				.encode(),
		);
		assert_eq!(
			CtRuntimeCall::CtMigrator(CtMigratorCall::EndLockdown).encode(),
			RuntimeCall::CtMigrator(pallet_ct_migrator::Call::<Runtime>::end_lockdown {}).encode(),
		);
		let accounts = vec![PortableAccountOf::<Runtime> {
			who: AccountId::new([1; 32]),
			free: 10,
			holds: Default::default(),
		}];
		// The relay chain's hand-written mirror of this call must encode to the same bytes as
		// the real call.
		assert_eq!(
			CtRuntimeCall::CtMigrator(CtMigratorCall::ReceiveAccounts {
				accounts: accounts.clone()
			})
			.encode(),
			RuntimeCall::CtMigrator(pallet_ct_migrator::Call::<Runtime>::receive_accounts {
				accounts
			})
			.encode(),
		);
		let paras = vec![PortableParaOf::<Runtime> {
			para_id: 2000,
			manager: AccountId::new([1; 32]),
			head_len: Some(32),
			locked: None,
			deposit: 10,
		}];
		assert_eq!(
			CtRuntimeCall::CtMigrator(CtMigratorCall::ReceiveParas { paras: paras.clone() })
				.encode(),
			RuntimeCall::CtMigrator(pallet_ct_migrator::Call::<Runtime>::receive_paras { paras })
				.encode(),
		);
		assert_eq!(
			CtRuntimeCall::CtMigrator(CtMigratorCall::ReceiveNextFreeParaId { para_id: 2001 })
				.encode(),
			RuntimeCall::CtMigrator(
				pallet_ct_migrator::Call::<Runtime>::receive_next_free_para_id { para_id: 2001 }
			)
			.encode(),
		);
	}
}
