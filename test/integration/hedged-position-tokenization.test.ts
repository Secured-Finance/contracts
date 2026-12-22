import { time } from '@openzeppelin/test-helpers';
import { expect } from 'chai';
import { ethers } from 'hardhat';

import { Side } from '../../utils/constants';
import { hexETH } from '../../utils/strings';
import { LIQUIDATION_THRESHOLD_RATE, PRICE_DIGIT } from '../common/constants';
import { deployContracts } from '../common/deployment';

describe('Integration Test: Offsetting rolled positions', () => {
  const unitPrice = 9400;
  const oneEther = ethers.utils.parseEther('1');

  for (const perpetual of [false, true]) {
    for (const netLender of [false, true]) {
      const token = perpetual
        ? 'perpetual ZC token'
        : 'fixed-maturity ZC token';
      const position = netLender ? 'net lender' : 'net borrower';

      it(`values the ${position} and caps ${token} withdrawals at the excess FV`, async () => {
        const [, holder, maker, participant] = await ethers.getSigners();
        const {
          genesisDate,
          genesisValueVault,
          lendingMarketController: controller,
          tokenVault,
        } = await deployContracts();
        await tokenVault.updateCurrency(hexETH, true);
        for (let i = 0; i < 2; i++) {
          await controller.createOrderBook(hexETH, genesisDate, genesisDate);
        }
        const [firstMaturity, maturity] = await controller.getMaturities(
          hexETH,
        );

        for (const user of [holder, maker, participant]) {
          const deposit = oneEther.mul(10);
          await tokenVault
            .connect(user)
            .deposit(hexETH, deposit, { value: deposit });
        }

        const rolledSide = perpetual ? Side.LEND : Side.BORROW;
        const currentSide = perpetual ? Side.BORROW : Side.LEND;
        await controller
          .connect(maker)
          .executeOrder(
            hexETH,
            firstMaturity,
            currentSide,
            oneEther,
            unitPrice,
          );
        await controller
          .connect(holder)
          .executeOrder(hexETH, firstMaturity, rolledSide, oneEther, unitPrice);

        await time.increaseTo(firstMaturity.sub(21600).toString());
        await controller
          .connect(maker)
          .executeOrder(hexETH, maturity, Side.LEND, oneEther, unitPrice);
        await controller
          .connect(participant)
          .executeOrder(hexETH, maturity, Side.BORROW, oneEther, unitPrice);
        await time.increaseTo(firstMaturity.toString());
        await controller.rotateOrderBooks(hexETH);
        await time.increaseTo(maturity.sub(3600).toString());

        const { amountInFV: rolledFV } = await controller.getGenesisValue(
          hexETH,
          holder.address,
        );
        const bookFVPercent = perpetual === netLender ? 99 : 101;
        const orderAmount = rolledFV
          .abs()
          .mul(bookFVPercent)
          .mul(unitPrice)
          .div(100 * PRICE_DIGIT);
        await controller
          .connect(maker)
          .executeOrder(hexETH, maturity, rolledSide, orderAmount, unitPrice);
        await controller
          .connect(holder)
          .executeOrder(hexETH, maturity, currentSide, orderAmount, unitPrice);

        const { futureValue: netFV } = await controller.getPosition(
          hexETH,
          maturity,
          holder.address,
        );
        const floor = await controller.getCurrentMinDebtUnitPrice(
          hexETH,
          maturity,
        );
        expect(floor).to.be.gt(unitPrice);

        const { claimableAmount, debtAmount } = await controller.calculateFunds(
          hexETH,
          holder.address,
          LIQUIDATION_THRESHOLD_RATE,
        );
        const tokenMaturity = perpetual ? 0 : maturity;
        const withdrawable = () =>
          controller.getWithdrawableZCTokenAmount(
            hexETH,
            tokenMaturity,
            holder.address,
          );

        if (!netLender) {
          expect(netFV).to.be.lt(0);
          expect(claimableAmount).to.equal(0);
          expect(debtAmount).to.equal(
            netFV
              .abs()
              .mul(floor)
              .add(PRICE_DIGIT / 2)
              .div(PRICE_DIGIT),
          );
          expect(await withdrawable()).to.equal(0);
          return;
        }

        expect(netFV).to.be.gt(0);
        expect(debtAmount).to.equal(0);
        expect(claimableAmount).to.equal(
          netFV
            .mul(unitPrice)
            .add(PRICE_DIGIT / 2)
            .div(PRICE_DIGIT),
        );

        const expected = perpetual
          ? await genesisValueVault[
              'calculateGVFromFV(bytes32,uint256,int256)'
            ](hexETH, 0, netFV)
          : netFV;
        expect(await withdrawable()).to.equal(expected);
        const zcToken = await ethers.getContractAt(
          'ZCToken',
          await controller.getZCToken(hexETH, tokenMaturity),
        );
        await controller
          .connect(holder)
          .withdrawZCToken(hexETH, tokenMaturity, expected);
        expect(await zcToken.balanceOf(holder.address)).to.equal(expected);
        const remaining = await controller.getPosition(
          hexETH,
          maturity,
          holder.address,
        );
        expect(remaining.futureValue).to.be.gte(0);
        expect(remaining.futureValue).to.be.lte(1);
      });
    }
  }
});
